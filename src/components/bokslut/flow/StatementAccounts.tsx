'use client'

import * as React from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverHeader } from '@/components/ui/slide-over'
import type { AnnualReportRowAccounts, RowAccounts } from '@/lib/bokslut/arsredovisning/flow/row-accounts'
import type { ArsredovisningData, StatementRow } from '@/lib/bokslut/arsredovisning/types'
import { huvudbokDrilldownHref } from '@/lib/reports/report-drilldown'
import { cn, formatRowAmount } from '@/lib/utils'
import { useAnnualReportFlow } from './flow-context'
import { StatementTable } from './StatementTable'

/** The report's three statement lists, as GET .../arsredovisning/accounts names them. */
export type StatementList = 'income_statement' | 'assets' | 'equity_liabilities'

type AccountsLoad = { status: 'ready'; data: AnnualReportRowAccounts } | { status: 'failed' }

/**
 * One read of the accounts per load of the report: both statement steps and
 * every row share it, and every new load (a revisit, a reload) reads again.
 * Keyed by the report as loaded, not by its printed amounts: a correction
 * that moves an amount between two accounts of one post prints the same
 * row. A failed read is forgotten, so a retry reads anew.
 */
const loads = new WeakMap<ArsredovisningData, Promise<AccountsLoad>>()

function readAccounts(periodId: string, report: ArsredovisningData): Promise<AccountsLoad> {
  const known = loads.get(report)
  if (known) return known
  const load = fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/accounts`)
    .then(async (response): Promise<AccountsLoad> => {
      const body = response.ok ? ((await response.json()) as { data?: AnnualReportRowAccounts }) : null
      return body?.data ? { status: 'ready', data: body.data } : { status: 'failed' }
    })
    .catch((): AccountsLoad => ({ status: 'failed' }))
  void load.then((result) => {
    if (result.status === 'failed') loads.delete(report)
  })
  loads.set(report, load)
  return load
}

/** The post a person opened: its list, its place in the list and its label. */
interface OpenedPost {
  list: StatementList
  index: number
  label: string
}

/**
 * A statement as the report prints it (StatementTable) whose posts open the
 * accounts behind them. The accounts are read when the pointer first comes
 * near the table, so a click rarely waits.
 */
export function StatementAccountsTable({
  list,
  rows,
  currentYear,
  previousYear,
}: {
  list: StatementList
  rows: readonly StatementRow[]
  currentYear: string
  previousYear: string | null
}) {
  const { periodId, report } = useAnnualReportFlow()
  const [drawer, setDrawer] = React.useState<{ open: boolean; post: OpenedPost | null }>({ open: false, post: null })
  const prefetch = () => void readAccounts(periodId, report)
  // The opened post as the report now prints it: a reload shows its new
  // amounts, and a post the report no longer prints there closes the drawer.
  const row = drawer.post ? rows[drawer.post.index] : undefined
  const shown = row && drawer.post && !row.is_heading && !row.is_total && row.label === drawer.post.label ? row : null
  return (
    <div onPointerEnter={prefetch} onFocusCapture={prefetch}>
      <StatementTable
        rows={rows}
        currentYear={currentYear}
        previousYear={previousYear}
        onRowClick={(clicked, index) => setDrawer({ open: true, post: { list, index, label: clicked.label } })}
      />
      <SlideOver open={drawer.open && shown !== null} onOpenChange={(open) => setDrawer((current) => ({ ...current, open }))}>
        <SlideOverContent aria-describedby={undefined}>
          {drawer.post && shown ? <RowAccountsPanel post={drawer.post} row={shown} /> : null}
        </SlideOverContent>
      </SlideOver>
    </div>
  )
}

function RowAccountsPanel({ post, row }: { post: OpenedPost; row: StatementRow }) {
  const t = useTranslations('annualReportFlow.accounts')
  return (
    <>
      <SlideOverHeader kicker={t('kicker')} title={row.label} />
      <SlideOverBody>
        <RowAccountsBody post={post} row={row} />
      </SlideOverBody>
    </>
  )
}

function RowAccountsBody({ post, row }: { post: OpenedPost; row: StatementRow }) {
  const t = useTranslations('annualReportFlow.accounts')
  const { periodId, report, reload } = useAnnualReportFlow()
  const [attempt, setAttempt] = React.useState(0)
  const [loaded, setLoaded] = React.useState<{ report: ArsredovisningData; attempt: number; load: AccountsLoad } | null>(null)

  React.useEffect(() => {
    let cancelled = false
    void readAccounts(periodId, report).then((load) => {
      if (!cancelled) setLoaded({ report, attempt, load })
    })
    return () => {
      cancelled = true
    }
  }, [periodId, report, attempt])

  const load = loaded && loaded.report === report && loaded.attempt === attempt ? loaded.load : null
  // Read anew for this load: a failed read is already forgotten
  // (readAccounts), and one that could not be matched is dropped here.
  const retry = () => {
    loads.delete(report)
    setAttempt((n) => n + 1)
  }

  if (!load) {
    return (
      <LateReveal className="space-y-3 pt-2">
        {[0, 1, 2, 3].map((placeholder) => (
          <div key={placeholder} className="flex items-center justify-between gap-6">
            <Skeleton className="h-3.5 w-48" />
            <Skeleton className="h-3.5 w-20" />
          </div>
        ))}
      </LateReveal>
    )
  }
  if (load.status === 'failed') return <AttnLine action={{ label: t('retry'), onClick: retry }}>{t('load_error')}</AttnLine>
  const list = load.data[post.list]
  if (!list) return <AttnLine action={{ label: t('retry'), onClick: retry }}>{t('unavailable')}</AttnLine>
  const entry = list[post.index]
  // The accounts were read after the page loaded the report: books that moved
  // in between show other figures, so the report is read again, and with it
  // the accounts (a new load reads anew) and this row.
  if (!entry || entry.label !== row.label || entry.current !== row.current || entry.previous !== row.previous) {
    return <AttnLine action={{ label: t('reload'), onClick: () => void reload() }}>{t('changed')}</AttnLine>
  }
  const previousPeriod = report.previous_period && entry.previous !== null && load.data.previous_available ? report.previous_period : null
  return (
    <AccountsTable
      entry={entry}
      current={report.fiscal_period}
      previous={previousPeriod}
      previousMissing={Boolean(report.previous_period) && entry.previous !== null && !load.data.previous_available}
    />
  )
}

interface Period {
  name: string
  period_start: string
  period_end: string
}

const AMOUNT_CELL = 'w-[104px] py-2 pl-3 text-right align-top whitespace-nowrap tabular-nums'

/** An account's amount, opening the account in the huvudbok for that year. */
function LedgerAmount({ value, account, period }: { value: number | null; account: string; period: Period }) {
  const t = useTranslations('annualReportFlow.accounts')
  if (value === null) return <td className={AMOUNT_CELL} />
  const label = t('open_ledger', { account, year: period.name })
  return (
    <td className={AMOUNT_CELL}>
      <Link
        href={huvudbokDrilldownHref(account, { fromDate: period.period_start, toDate: period.period_end })}
        aria-label={label}
        title={label}
        className="underline decoration-transparent underline-offset-[3px] transition-colors duration-150 outline-none hover:decoration-foreground/40 focus-visible:decoration-foreground/60"
      >
        {formatRowAmount(value)}
      </Link>
    </td>
  )
}

function Amount({ value, className }: { value: number | null; className?: string }) {
  return <td className={cn(AMOUNT_CELL, className)}>{value === null ? null : formatRowAmount(value)}</td>
}

function AccountsTable({
  entry,
  current,
  previous,
  previousMissing,
}: {
  entry: RowAccounts
  current: Period
  /** Null without a comparison column. */
  previous: Period | null
  /** The report has a comparison year whose accounts could not be read. */
  previousMissing: boolean
}) {
  const t = useTranslations('annualReportFlow.accounts')
  const rounds = (value: number | null) => value !== null && value !== 0
  const hasRounding = rounds(entry.rounding.current) || (previous !== null && rounds(entry.rounding.previous))
  const columns = previous ? 3 : 2
  return (
    <div className="space-y-4">
      {!entry.ties ? <AttnLine>{t('untied')}</AttnLine> : null}
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr className="border-b-hairline">
            <th scope="col" className="h-[34px] pr-3 text-left text-xs font-medium text-muted-foreground">
              {t('account')}
            </th>
            <th scope="col" className="h-[34px] w-[104px] pl-3 text-right text-xs font-medium text-muted-foreground">
              {current.name}
            </th>
            {previous ? (
              <th scope="col" className="h-[34px] w-[104px] pl-3 text-right text-xs font-medium text-muted-foreground">
                {previous.name}
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody data-ph-mask="">
          {entry.accounts.length === 0 && !entry.income_statement_result ? (
            <tr className="border-b-hairline">
              <td colSpan={columns} className="py-3 text-muted-foreground">
                {t('none')}
              </td>
            </tr>
          ) : null}
          {entry.accounts.map((line) => (
            <tr key={line.account_number} className="border-b-hairline">
              <td className="py-2 pr-3 align-top">
                <div className="flex gap-2.5">
                  <span className="w-9 shrink-0 tabular-nums text-muted-foreground">{line.account_number}</span>
                  <div className="min-w-0">
                    <div>{line.account_name}</div>
                    {line.reclassified ? <div className="mt-0.5 text-xs text-muted-foreground">{t('reclassified')}</div> : null}
                  </div>
                </div>
              </td>
              <LedgerAmount value={line.current} account={line.account_number} period={current} />
              {previous ? <LedgerAmount value={line.previous} account={line.account_number} period={previous} /> : null}
            </tr>
          ))}
          {entry.income_statement_result ? (
            <tr className="border-b-hairline">
              <td className="py-2 pr-3">{t('result_line')}</td>
              <Amount value={entry.income_statement_result.current} />
              {previous ? <Amount value={entry.income_statement_result.previous} /> : null}
            </tr>
          ) : null}
          {hasRounding ? (
            <tr className="border-b-hairline text-muted-foreground">
              <td className="py-2 pr-3">{entry.ties ? t('rounding') : t('difference')}</td>
              <Amount value={entry.rounding.current} />
              {previous ? <Amount value={entry.rounding.previous} /> : null}
            </tr>
          ) : null}
          <tr className="border-t-total">
            <td className="py-2 pr-3 font-medium text-strong">{t('total')}</td>
            <Amount value={entry.current} className="font-medium text-strong" />
            {previous ? <Amount value={entry.previous} className="font-medium text-strong" /> : null}
          </tr>
        </tbody>
      </table>
      <div className="space-y-1 text-xs leading-[18px] text-muted-foreground">
        {entry.accounts.length > 0 ? <div>{t('ledger_hint')}</div> : null}
        {hasRounding && entry.ties ? <div>{t('ore_note')}</div> : null}
        {entry.income_statement_result ? <div>{t('derived_note')}</div> : null}
        {entry.previous_before_disposition ? <div>{t('before_disposition_note')}</div> : null}
        {previousMissing ? <div>{t('no_previous')}</div> : null}
      </div>
    </div>
  )
}
