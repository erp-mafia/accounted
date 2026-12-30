import { cache, Suspense, type ReactNode } from 'react'
import Link from 'next/link'
import { getLocale, getTranslations } from 'next-intl/server'
import { ChevronRightIcon } from '@/components/icons'
import {
  BankCurveChart,
  BLOCK_SPLIT_CLASS,
  BlockAgrees,
  BlockFigure,
  BlockNote,
  BlockTitle,
  CostBars,
  HemBlockSkeleton,
  OverdueShare,
  PreparedShares,
  PreparerDot,
  ResultBarsChart,
} from '@/components/dashboard/HemBlockParts'
import { HemBringBooks, HemConnectBank, HemConnectBankButton, HemConnectSkatteverket } from '@/components/dashboard/HemConnectLazy'
import { HelpPopover } from '@/components/ui/help-popover'
import { agentDisplayName, attributionWordsFrom } from '@/lib/attribution/format-actor'
import { fiscalYearName, fiscalYearShortName, resolveCurrentPeriodId } from '@/lib/bookkeeping/suggest-fiscal-period'
import { DEFAULT_VERIFIKAT_LIST_QUERY, writeVerifikatListQuery } from '@/lib/bookkeeping/verifikat-list-query'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { monthName, shortDate, shortMonthName } from '@/lib/byra/tasks/format'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { loadOpening } from '@/lib/forecast/adapters/opening'
import { openingBank, type KnownPaymentGroup } from '@/lib/forecast/known-left'
import type { CompanyBankState } from '@/lib/bank-sync/company-bank-state'
import { hasOwnEntry } from '@/lib/bookkeeping/own-entries'
import { isEntityType } from '@/lib/company/entity-type'
import type { HemBlockId } from '@/lib/hem/blocks'
import { deadlineHref } from '@/lib/hem/deadline-href'
import { bankCurve, resultBars } from '@/lib/hem/charts'
import { readHemMonth, type HemMonth, type HemMonthDays, type MonthAgent, type MonthPreparer } from '@/lib/hem/month'
import { createLogger } from '@/lib/logger'
import { checkBankBalance, type BankBalanceCheckAccount } from '@/lib/reconciliation/bank-balance-check'
import { getSkattekontoReconciliationStatus } from '@/lib/reconciliation/skattekonto-reconciliation'
import { generateKpiReport } from '@/lib/reports/kpi-report'
import { formatWholeKr } from '@/lib/utils'
import { DECISION_INBOX_PATH } from '@/lib/worklist/decision-inbox-address'
import { countCompletedSieImports, readLeftAfterKnownPayments, readNextDeadlines, readNextVatDeadline, readSkattekontoPaymentDue } from './hem-reads'
import { getDashboardAuthContext, getDashboardCompanyMemberships, getDashboardFiscalPeriods } from './request-context'

/**
 * Hem's blocks (lib/hem/blocks.ts), each an async server component behind its
 * own <Suspense>: a slow read holds up its own block and nothing else, and a
 * block that is switched off is never read. Every figure is one another page
 * shows too, from the same reader; the title leads there. A read that fails
 * says so in its block: a figure is never shown as zero for it.
 */

const log = createLogger('hem/blocks')

/**
 * What the empty blocks may offer to connect (components/dashboard/HemConnect),
 * null where there is nothing to offer: it is connected, Kom igång is open
 * and has the steps, or the person may not write.
 */
export interface HemOffers {
  bank: { state: CompanyBankState | null } | null
  /** Asked only where nothing is booked or imported: ResultBlock reads that itself. */
  books: { setupCompleted: boolean } | null
  skatteverket: { ombudEnabled: boolean; ombudWaiting: boolean } | null
}

interface BlockProps {
  companyId: string
  userId: string
  today: string
  offers: HemOffers
}

/** The answer, or null with a log line when the read failed. */
async function orFailed<T>(block: HemBlockId, companyId: string, read: Promise<T>): Promise<{ value: T } | null> {
  try {
    return { value: await read }
  } catch (err) {
    log.warn('a Hem block could not be read', { block, companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/** A query's rows; its error is thrown, so orFailed tells of it like of any other failed read. */
async function rowsOf<T>(query: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await query
  if (error) throw new Error(error.message)
  return data
}

async function Failed({ title, href }: { title: string; href: string }) {
  const t = await getTranslations('hem_overview')
  return (
    <>
      <BlockTitle href={href}>{title}</BlockTitle>
      <BlockNote>{t('block_failed')}</BlockNote>
    </>
  )
}

/* ------------------------------------------------------------------ month */

const readMonth = cache(async (companyId: string, today: string) => readHemMonth((await getDashboardAuthContext()).supabase, companyId, today))

/** The verifikat list on the month's days, whatever year the sidebar has chosen. */
const monthListHref = ({ from, to }: HemMonthDays) =>
  `/bookkeeping?${writeVerifikatListQuery('', { ...DEFAULT_VERIFIKAT_LIST_QUERY, dateFrom: from, dateTo: to, visitScope: { periodId: null } })}`

const PREPARERS: readonly MonthPreparer[] = ['agent', 'person', 'automatic', 'imported']

/** What is booked this month, who prepared it and what is left: the work done here, where the other blocks show the company. */
async function MonthBlock({ companyId, today }: BlockProps) {
  const [t, tWho, locale, read] = await Promise.all([
    getTranslations('hem_overview'),
    getTranslations('attribution'),
    getLocale(),
    orFailed('month', companyId, readMonth(companyId, today)),
  ])
  if (!read) return <Failed title={t('block_month')} href="/bookkeeping" />
  const month: HemMonth = read.value
  const nameOf = (days: HemMonthDays) => monthName(Number(days.from.slice(5, 7)), locale)
  const words = attributionWordsFrom(tWho)
  const agentName = (agent: MonthAgent) => agentDisplayName(agent.actorType, agent.actorLabel, words)
  const names = [...new Set(month.agents.map(agentName))]
  const { prepared } = month
  const parts = prepared
    ? PREPARERS.filter((by) => prepared[by] > 0).map((by) => ({
        by,
        count: prepared[by],
        label: by === 'agent' ? t('month_agent', { name: names.length === 1 ? names[0] : t('month_ai'), count: prepared.agent }) : t(`month_${by}`, { count: prepared[by] }),
      }))
    : []
  const { before } = month
  const left =
    month.left > 0
      ? before
        ? t('month_left_both', { count: month.left, before: before.left, month: nameOf(before) })
        : t('month_left', { count: month.left })
      : before && t('month_left_before', { count: before.left, month: nameOf(before) })
  return (
    <div className={BLOCK_SPLIT_CLASS}>
      <div>
        <div className="flex items-center gap-2">
          <BlockTitle href={monthListHref(month)}>{t('title_month', { month: nameOf(month) })}</BlockTitle>
          <HelpPopover>
            <p className="font-medium text-strong">{t('month_help_title')}</p>
            <ol className="mt-1.5 list-decimal space-y-1 pl-4">
              {(['month_help_in', 'month_help_ask', 'month_help_approve', 'month_help_after'] as const).map((key) => <li key={key}>{t(key)}</li>)}
            </ol>
          </HelpPopover>
        </div>
        {month.booked > 0 ? <BlockFigure amount={month.booked} unit={t('month_unit', { count: month.booked })} /> : <BlockNote>{t('month_none')}</BlockNote>}
        {parts.length > 0 && <PreparedShares parts={parts} />}
        {left ? (
          <BlockNote>
            <Link href={DECISION_INBOX_PATH} className="rounded-sm text-foreground underline underline-offset-[3px] transition-colors duration-150 hover:text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70">{left}</Link>
          </BlockNote>
        ) : (
          month.hasBankRows && <div className="mt-1.5"><BlockAgrees>{t('month_left_none')}</BlockAgrees></div>
        )}
      </div>
      {month.latest.length > 0 && (
        <ul>
          {month.latest.map((row) => (
            <li key={row.id} className="border-b-hairline last:border-b-0">
              <Link
                href={`/bookkeeping/${row.id}`}
                className="-mx-2 flex min-h-10 items-center gap-3 rounded-md px-2 py-2 text-[13px] transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
              >
                <PreparerDot by={row.by} label={row.agent ? agentName(row.agent) : t(`month_by_${row.by}`)} />
                <span className="w-[52px] shrink-0 whitespace-nowrap text-muted-foreground">{shortDate(row.date, locale)}</span>
                <span className="min-w-0 flex-1 truncate text-strong" data-ph-mask="">{row.text}</span>
                <span className="shrink-0 whitespace-nowrap text-right tabular-nums" data-ph-mask="">{formatWholeKr(row.amount)}</span>
                <span className="hidden w-[44px] shrink-0 text-right tabular-nums text-muted-foreground @md:block">{formatVoucher(row)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------- bank */

/** The bank balance and its course; without the course (a source could not be read) the balance alone. */
const readBank = cache(async (companyId: string, today: string) => {
  const { supabase } = await getDashboardAuthContext()
  const left = await readLeftAfterKnownPayments(companyId, today)
  const bank = left?.bank ?? openingBank((await loadOpening(supabase, companyId, today)).opening)
  return bank && { left, amount: bank.amount, booked: bank.source === 'booked', staleSince: bank.stale ? bank.reported_on : null, accountIds: bank.account_ids }
})

type BankAccountRow = BankBalanceCheckAccount & { name: string | null; bank_connection: { bank_name: string | null } | null }

const readBankAccounts = cache(async (companyId: string, ids: string): Promise<BankAccountRow[]> => {
  if (!ids) return []
  const { supabase } = await getDashboardAuthContext()
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('id, name, ledger_account, currency, is_primary, balance, balance_updated_at, balance_reference, bank_connection:bank_connections(bank_name)')
    .eq('company_id', companyId)
    .in('id', ids.split(','))
  if (error) throw new Error(error.message)
  return (data ?? []) as unknown as BankAccountRow[]
})

/** "Stämmer" once the own balance of every account in the figure is what the books hold; else nothing, and never a wait for the figure. */
async function BankAgrees({ companyId, ids }: { companyId: string; ids: string }) {
  const { supabase } = await getDashboardAuthContext()
  const checks = await orFailed('bank', companyId, readBankAccounts(companyId, ids).then((accounts) =>
    Promise.all(accounts.map((account) => checkBankBalance(supabase, companyId, account)))))
  if (!checks || checks.value.length !== ids.split(',').length || !checks.value.every(({ check }) => check?.difference === 0)) return null
  const t = await getTranslations('hem_overview')
  return <BlockAgrees>{t('agrees')}</BlockAgrees>
}

async function BankBlock({ companyId, today, offers }: BlockProps) {
  const [t, locale, read] = await Promise.all([getTranslations('hem_overview'), getLocale(), orFailed('bank', companyId, readBank(companyId, today))])
  const href = '/reports/likviditetsprognos'
  if (!read) return <Failed title={t('title_bank')} href={href} />
  const bank = read.value
  if (!bank) {
    return offers.bank ? (
      <HemConnectBank title={t('title_bank')} href={href} bankState={offers.bank.state} />
    ) : (
      <>
        <BlockTitle href={href}>{t('title_bank')}</BlockTitle>
        <BlockNote>{t('bank_none')}</BlockNote>
      </>
    )
  }
  const ids = bank.accountIds.join(',')
  const accounts = (await orFailed('bank', companyId, readBankAccounts(companyId, ids)))?.value ?? []
  const logos = [...new Set(accounts.map((account) => bankLogoUrl(account.bank_connection?.bank_name, account.name)).filter((url): url is string => url !== null))].slice(0, 3)

  const left = bank.left
  const curve = left ? bankCurve({ today, through: left.through, balance: left.bank.amount, steps: left.steps }) : null
  const names = (groups: KnownPaymentGroup[]) => [...new Set(groups.map((group) => t(`paid_${group}`)))].join(', ')
  return (
    <div className={BLOCK_SPLIT_CLASS}>
      <div>
        <BlockTitle href={href} logos={logos}>{t(bank.booked ? 'title_bank_booked' : 'title_bank')}</BlockTitle>
        <BlockFigure amount={bank.amount} />
        {bank.staleSince ? (
          <BlockNote className="mt-0">{t('bank_as_of', { date: shortDate(bank.staleSince, locale, today) })}</BlockNote>
        ) : (
          <div className="min-h-5">
            {ids && !bank.booked && <Suspense fallback={null}><BankAgrees companyId={companyId} ids={ids} /></Suspense>}
          </div>
        )}
        {offers.bank && <HemConnectBankButton bankState={offers.bank.state} />}
      </div>
      {curve && left && (
        <BankCurveChart
          curve={curve}
          labels={{
            title: t('bank_chart', { date: shortDate(left.through, locale, today), amount: formatWholeKr(left.left) }),
            today: t('today'),
            through: shortDate(left.through, locale),
            left: formatWholeKr(left.left),
            belowZero: left.left < 0,
            days: curve.days.map((day) => {
              const date = shortDate(day.date, locale)
              const name = names(day.groups)
              return { date, name, sentence: t('bank_day', { date, name, amount: formatWholeKr(day.amount), after: formatWholeKr(day.after) }) }
            }),
          }}
        />
      )}
    </div>
  )
}

/* ------------------------------------------------------------- key figures */

/** The KPI report for the fiscal year today lies in, the one Nyckeltal opens on: one read for every block of its figures. */
const readKpi = cache(async (companyId: string, userId: string, today: string) => {
  const [{ supabase }, periods] = await Promise.all([getDashboardAuthContext(), getDashboardFiscalPeriods()])
  if (periods.error) throw new Error(periods.error.message)
  const periodId = resolveCurrentPeriodId(periods.data ?? [], today)
  if (!periodId) return null
  const outcome = await generateKpiReport({ supabase, companyId, userId, log }, { period_id: periodId })
  if (!outcome.ok) throw new Error(outcome.code)
  return outcome.dryRun ? null : outcome.data
})

const yearOf = (period: { start: string; end: string }) => fiscalYearShortName(fiscalYearName(period.start, period.end))

/** Nothing is booked in the company, here or by an import. */
async function hasNoBooks(companyId: string): Promise<boolean> {
  const { supabase } = await getDashboardAuthContext()
  const [imports, booked] = await Promise.all([countCompletedSieImports(companyId), hasOwnEntry(supabase, companyId)])
  if (imports.error) throw new Error(imports.error.message)
  return !imports.count && !booked
}

async function ResultBlock({ companyId, userId, today, offers }: BlockProps) {
  const [t, locale, read] = await Promise.all([getTranslations('hem_overview'), getLocale(), orFailed('result', companyId, readKpi(companyId, userId, today))])
  if (!read) return <Failed title={t('block_result')} href="/kpi" />
  const kpi = read.value
  if (!kpi) return <><BlockTitle href="/kpi">{t('block_result')}</BlockTitle><BlockNote>{t('no_year')}</BlockNote></>
  const title = t('title_result', { year: yearOf(kpi.period) })
  if (kpi.months.every((month) => !month.income && !month.expenses)) {
    // A failed read asks nothing: a company with books is never told to bring them.
    if (offers.books && (await orFailed('result', companyId, hasNoBooks(companyId)))?.value) {
      return <HemBringBooks title={title} href="/kpi" setupCompleted={offers.books.setupCompleted} />
    }
    return <><BlockTitle href="/kpi">{title}</BlockTitle><BlockNote>{t('result_none')}</BlockNote></>
  }
  const chart = resultBars(kpi.months, kpi.period.start, today)
  return (
    <div className={BLOCK_SPLIT_CLASS}>
      <div>
        <BlockTitle href="/kpi">{title}</BlockTitle>
        <BlockFigure amount={kpi.netResult} />
      </div>
      <ResultBarsChart
        chart={chart}
        title={t('result_chart')}
        labels={chart.bars.map((bar) => {
          const month = shortMonthName(bar.month, locale)
          return { month, sentence: t(bar.state === 'running' ? 'result_month_running' : 'result_month', { month, amount: formatWholeKr(bar.net) }) }
        })}
      />
    </div>
  )
}

async function OwedBlock({ companyId, userId, today, side }: BlockProps & { side: 'receivables' | 'payables' }) {
  const [t, read] = await Promise.all([getTranslations('hem_overview'), orFailed(side, companyId, readKpi(companyId, userId, today))])
  const href = side === 'receivables' ? '/invoices' : '/supplier-invoices'
  if (!read) return <Failed title={t(`title_${side}`)} href={href} />
  const kpi = read.value
  if (!kpi) return <><BlockTitle href={href}>{t(`title_${side}`)}</BlockTitle><BlockNote>{t('no_year')}</BlockNote></>
  const [total, overdue] = side === 'receivables' ? [kpi.outstandingReceivables, kpi.overdueReceivables] : [kpi.outstandingPayables, kpi.overduePayables]
  return (
    <>
      <BlockTitle href={href}>{t(`title_${side}`)}</BlockTitle>
      <BlockFigure amount={total} />
      {overdue > 0 && <OverdueShare total={total} overdue={overdue} label={t('overdue', { amount: formatWholeKr(overdue) })} />}
    </>
  )
}

async function VatBlock({ companyId, userId, today }: BlockProps) {
  const [t, locale, read, due] = await Promise.all([
    getTranslations('hem_overview'),
    getLocale(),
    orFailed('vat', companyId, readKpi(companyId, userId, today)),
    orFailed('vat', companyId, rowsOf(readNextVatDeadline(companyId, today))),
  ])
  const href = '/reports/vat-declaration'
  if (!read) return <Failed title={t('block_vat')} href={href} />
  if (!read.value) return <><BlockTitle href={href}>{t('block_vat')}</BlockTitle><BlockNote>{t('no_year')}</BlockNote></>
  const vat = read.value.vatLiability
  return (
    <>
      <BlockTitle href={href}>{t(vat < 0 ? 'title_vat_back' : 'title_vat')}</BlockTitle>
      <BlockFigure amount={Math.abs(vat)} />
      {!due && <BlockNote className="mt-0">{t('due_failed')}</BlockNote>}
      {due?.value && <BlockNote className="mt-0">{t('vat_due', { date: shortDate(due.value.due_date, locale, today) })}</BlockNote>}
    </>
  )
}

async function CostsBlock({ companyId, userId, today }: BlockProps) {
  const [t, read] = await Promise.all([getTranslations('hem_overview'), orFailed('costs', companyId, readKpi(companyId, userId, today))])
  if (!read) return <Failed title={t('block_costs')} href="/kpi" />
  const kpi = read.value
  if (!kpi) return <><BlockTitle href="/kpi">{t('block_costs')}</BlockTitle><BlockNote>{t('no_year')}</BlockNote></>
  const rows = kpi.topExpenseAccounts.slice(0, 5).map((row) => ({ key: row.account_number, name: row.account_name, amount: row.total }))
  return (
    <>
      <BlockTitle href="/kpi">{t('title_costs', { year: yearOf(kpi.period) })}</BlockTitle>
      {rows.length > 0 ? <CostBars rows={rows} /> : <BlockNote>{t('costs_none')}</BlockNote>}
    </>
  )
}

/* ------------------------------------------------- deadlines, tax account */

/** The company as a deadline's page is picked for it; what cannot be read leaves the page without its year, or the list. */
async function readDeadlineCompany(companyId: string, today: string) {
  const [memberships, periods] = await Promise.all([getDashboardCompanyMemberships(), getDashboardFiscalPeriods()])
  const company = memberships.data?.find((membership) => membership.company_id === companyId)?.companies as { entity_type?: unknown } | null | undefined
  const entityType = company?.entity_type
  return { entityType: isEntityType(entityType) ? entityType : null, fiscalPeriods: periods.data ?? [], today }
}

async function DeadlinesBlock({ companyId, today }: BlockProps) {
  const [t, locale, read, company] = await Promise.all([
    getTranslations('hem_overview'),
    getLocale(),
    orFailed('deadlines', companyId, rowsOf(readNextDeadlines(companyId, today))),
    readDeadlineCompany(companyId, today),
  ])
  if (!read) return <Failed title={t('block_deadlines')} href="/deadlines" />
  const deadlines = read.value ?? []
  return (
    <>
      <BlockTitle href="/deadlines">{t('block_deadlines')}</BlockTitle>
      {deadlines.length > 0 ? (
        <ul className="mt-1">
          {deadlines.map((deadline) => (
            <li key={deadline.id} className="border-b-hairline last:border-b-0">
              <Link
                href={deadlineHref(deadline, company)}
                className="group -mx-2 flex min-h-10 items-center gap-4 rounded-md px-2 py-2 text-[13px] transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
              >
                <span className="w-[60px] shrink-0 whitespace-nowrap text-muted-foreground">{shortDate(deadline.due_date, locale)}</span>
                <span className="min-w-0 flex-1 text-strong" data-ph-mask="">{deadline.title}</span>
                <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-150 group-hover:opacity-100 pointer-coarse:opacity-100" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <BlockNote>{t('deadlines_none')}</BlockNote>
      )}
    </>
  )
}

const readSkattekonto = cache(async (companyId: string, today: string) => {
  const { supabase } = await getDashboardAuthContext()
  return getSkattekontoReconciliationStatus(supabase, companyId, { today })
})

const SKATTEVERKET_LOGO = ['/logos/skatteverket_color.svg']

async function TaxAccountBlock({ companyId, today, offers }: BlockProps) {
  const [t, locale, read, payment] = await Promise.all([
    getTranslations('hem_overview'),
    getLocale(),
    orFailed('tax_account', companyId, readSkattekonto(companyId, today)),
    orFailed('tax_account', companyId, readSkattekontoPaymentDue(companyId)),
  ])
  if (!read) return <Failed title={t('block_tax_account')} href="/skattekonto" />
  const status = read.value
  const balance = status?.external_balance ?? null
  const due = payment?.value
  const toPay = (
    <>
      {!payment && <BlockNote>{t('due_failed')}</BlockNote>}
      {due && (
        <BlockNote>
          <span data-ph-mask="">
            {due.kind === 'negative_balance'
              ? t('tax_account_pay_now', { amount: formatWholeKr(due.amount) })
              : t('tax_account_pay', { amount: formatWholeKr(due.amount), date: shortDate(due.due, locale, today) })}
          </span>
        </BlockNote>
      )}
    </>
  )
  if (offers.skatteverket) {
    return (
      <HemConnectSkatteverket
        title={t('block_tax_account')}
        href="/skattekonto"
        logos={SKATTEVERKET_LOGO}
        figure={balance === null ? null : <BlockFigure amount={balance} />}
        {...offers.skatteverket}
      >
        {toPay}
      </HemConnectSkatteverket>
    )
  }
  return (
    <>
      <BlockTitle href="/skattekonto" logos={SKATTEVERKET_LOGO}>{t('block_tax_account')}</BlockTitle>
      {balance === null ? <BlockNote>{t('tax_account_none')}</BlockNote> : <BlockFigure amount={balance} />}
      {balance !== null && status?.is_reconciled && !status.stale && <BlockAgrees>{t('agrees')}</BlockAgrees>}
      {toPay}
    </>
  )
}

/* -------------------------------------------------------------------- all */

const BLOCKS: Record<HemBlockId, (props: BlockProps) => ReactNode> = {
  month: (props) => <MonthBlock {...props} />,
  bank: (props) => <BankBlock {...props} />,
  result: (props) => <ResultBlock {...props} />,
  deadlines: (props) => <DeadlinesBlock {...props} />,
  tax_account: (props) => <TaxAccountBlock {...props} />,
  receivables: (props) => <OwedBlock {...props} side="receivables" />,
  payables: (props) => <OwedBlock {...props} side="payables" />,
  vat: (props) => <VatBlock {...props} />,
  costs: (props) => <CostsBlock {...props} />,
}

/** The blocks shown, ready to stream; the rest are not read. */
export function hemBlockNodes(ids: readonly HemBlockId[], who: { companyId: string; userId: string; now: Date; offers: HemOffers }): Partial<Record<HemBlockId, ReactNode>> {
  const props: BlockProps = { companyId: who.companyId, userId: who.userId, today: todayIsoStockholm(who.now), offers: who.offers }
  return Object.fromEntries(ids.map((id) => [id, <Suspense key={id} fallback={<HemBlockSkeleton id={id} />}>{BLOCKS[id](props)}</Suspense>]))
}

/**
 * Starts the slow reads of the blocks shown before the page around them is
 * ready to draw them. Each is request-cached, so its block waits for the same
 * answer; a failure is told there.
 */
export function startHemBlockReads(ids: readonly HemBlockId[], who: { companyId: string; userId: string; now: Date }): void {
  const today = todayIsoStockholm(who.now)
  const started: Promise<unknown>[] = []
  if (ids.includes('month')) started.push(readMonth(who.companyId, today))
  if (ids.includes('bank')) started.push(readBank(who.companyId, today))
  if (ids.some((id) => id === 'result' || id === 'receivables' || id === 'payables' || id === 'vat' || id === 'costs')) started.push(readKpi(who.companyId, who.userId, today))
  if (ids.includes('tax_account')) started.push(readSkattekonto(who.companyId, today))
  for (const read of started) {
    read.catch(() => {
      // Safe to ignore here: the block that shows the answer waits for the same read, logs the failure and says it (orFailed).
    })
  }
}
