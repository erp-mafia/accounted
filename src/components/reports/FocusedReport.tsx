'use client'

import { Suspense, useEffect, useMemo, useState } from 'react'
import dynamic from 'next/dynamic'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { EmptyNoFiscalYear, EmptyState } from '@/components/ui/empty-state'
import { ReportBodyLoading, ReportPageLoading, ReportStepsLoading } from '@/components/reports/ReportLoading'
import { StepBarSkeleton } from '@/components/ui/step-bar'
import { REPORT_FILTER_SLOT_ID, REPORT_TOOLBAR_SLOT_ID } from '@/components/reports/ReportExportMenu'
import { useCompany } from '@/contexts/CompanyContext'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { ReportDateRange, type DateRangeValue } from '@/components/common/ReportDateRange'
import { DimensionFilter, type DimensionFilterValue } from '@/components/reports/DimensionFilter'
import { BudgetPicker } from '@/components/reports/BudgetPicker'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { useResultatrapportView } from '@/components/reports/useResultatrapportView'
import { ReportPrintHeader } from '@/components/reports/ReportPrintHeader'
import { Ink2FilingHelp } from '@/components/reports/Ink2FilingHelp'
import { NeFilingHelp } from '@/components/reports/NeFilingHelp'
import { DATE_RANGE_SLUGS, DIMENSION_FILTER_SLUGS, getReport } from '@/lib/reports/catalog'
import {
  huvudbokDrilldownHref,
  parseDrilldownParams,
  periodForWindow,
  withReportState,
} from '@/lib/reports/report-drilldown'
import { prepareFiscalPeriods } from '@/lib/reference-data/fiscal-scope'
import type { AccountDrilldown } from '@/components/reports/drilldown-click'
import type { ResultatrapportView as ResultatrapportViewChoice } from '@/lib/reports/month-grid'
import type { FiscalPeriod } from '@/types'

import { filesIncomeReturn, isEntityType, usesInk2 } from '@/lib/company/entity-type'
const TrialBalanceView = dynamic(() => import('./lazy-views/TrialBalanceView'), { loading: ReportBodyLoading })
const IncomeStatementView = dynamic(() => import('./lazy-views/IncomeStatementView'), { loading: ReportBodyLoading })
const BalanceSheetView = dynamic(() => import('./lazy-views/BalanceSheetView'), { loading: ReportBodyLoading })
const ResultatrapportView = dynamic(() => import('./lazy-views/ResultatrapportView'), { loading: ReportBodyLoading })
const ResultatrapportMonthsView = dynamic(() => import('./lazy-views/ResultatrapportMonthsView'), { loading: ReportBodyLoading })
const BalansrapportView = dynamic(() => import('./lazy-views/BalansrapportView'), { loading: ReportBodyLoading })
// Standalone: the view owns its title bar, so the import stage shows one too.
const VatDeclarationView = dynamic(() => import('./lazy-views/VatDeclarationView'), {
  loading: () => (
    <>
      <ReportPageLoading />
      <StepBarSkeleton />
    </>
  ),
})
const SupplierLedgerView = dynamic(() => import('./lazy-views/SupplierLedgerView'), { loading: ReportBodyLoading })
const GeneralLedgerView = dynamic(() => import('./lazy-views/GeneralLedgerView'), { loading: ReportBodyLoading })
const JournalRegisterView = dynamic(() => import('./lazy-views/JournalRegisterView'), { loading: ReportBodyLoading })
const ARLedgerView = dynamic(() => import('./lazy-views/ARLedgerView'), { loading: ReportBodyLoading })
const DimensionPnlView = dynamic(() => import('./lazy-views/DimensionPnlView'), { loading: ReportBodyLoading })
const DimensionCrossView = dynamic(() => import('./lazy-views/DimensionCrossView'), { loading: ReportBodyLoading })
const NEDeclarationView = dynamic(() =>
  import('./NEDeclarationView').then((module) => ({ default: module.NEDeclarationView })),
  { loading: ReportBodyLoading },
)
const PeriodiskSammanstallningView = dynamic(() =>
  import('./PeriodiskSammanstallningView').then((module) => ({ default: module.PeriodiskSammanstallningView })),
  { loading: ReportBodyLoading },
)
const OssUnderlagView = dynamic(() =>
  import('./OssUnderlagView').then((module) => ({ default: module.OssUnderlagView })),
  { loading: ReportBodyLoading },
)
const VatRegistrationReportView = dynamic(() =>
  import('./VatRegistrationReportView').then((module) => ({ default: module.VatRegistrationReportView })),
  { loading: ReportBodyLoading },
)
const INK2DeclarationView = dynamic(() =>
  import('./INK2DeclarationView').then((module) => ({ default: module.INK2DeclarationView })),
  { loading: ReportStepsLoading },
)
const INK3UnderlagView = dynamic(() =>
  import('./INK3UnderlagView').then((module) => ({ default: module.INK3UnderlagView })),
  { loading: ReportStepsLoading },
)
const BehandlingshistorikView = dynamic(() =>
  import('./BehandlingshistorikView').then((module) => ({ default: module.BehandlingshistorikView })),
  { loading: ReportBodyLoading },
)
const BokslutsbilagorView = dynamic(() =>
  import('./BokslutsbilagorView').then((module) => ({ default: module.BokslutsbilagorView })),
  { loading: ReportBodyLoading },
)
const SystemdokumentationView = dynamic(() =>
  import('./SystemdokumentationView').then((module) => ({ default: module.SystemdokumentationView })),
  { loading: ReportBodyLoading },
)
const SemesterskuldView = dynamic(() =>
  import('./SemesterskuldView').then((module) => ({ default: module.SemesterskuldView })),
  { loading: ReportBodyLoading },
)
const LonejournalView = dynamic(() =>
  import('./LonejournalView').then((module) => ({ default: module.LonejournalView })),
  { loading: ReportBodyLoading },
)

/** The income declarations belong to Bokslut in the menu (nav-v3), so that is their parent. */
const YEAR_END_DECLARATION_SLUGS = new Set(['ink2-declaration', 'ne-declaration', 'ink3-declaration'])

/** The reports that are rows of the Rapporter menu (nav-v3), with the row's label key. */
const MENU_REPORT_LABEL_KEYS: Record<string, string> = {
  resultatrapport: 'v3_report_result',
  balansrapport: 'v3_report_balance',
  huvudbok: 'v3_report_ledger',
}

/** The reports that take a budget (accounted#134): Budget and Avvikelse beside the actuals. */
const BUDGET_SLUGS = new Set(['resultatrapport', 'dimension-pnl'])

/**
 * The filterable reports that sum several values of a dimension (a group of
 * kostnadsställen). The huvudbok pages one value's lines, so it takes one.
 */
const SEVERAL_DIMENSION_VALUES_SLUGS = new Set(['resultatrapport', 'income-statement'])

/** The window of a view that always covers the whole fiscal year (the resultatrapport per month). */
const WHOLE_YEAR: DateRangeValue = {}

/**
 * The focused single-report experience at /reports/[slug]. Carries one report:
 * a back link to the library, the shared fiscal-year selector (restored from
 * localStorage so it matches the year picked on the landing), the report's
 * optional date-range control, and the report body. Drilling into an account
 * navigates to /reports/huvudbok?account=… with the report's window and
 * dimension filter: drill state lives in the URL, and the huvudbok opens on
 * it. Each report also keeps its own window and filter in its URL, so back,
 * reload and a second window open on what it showed.
 */
function FocusedReportInner({
  slug,
  initialPeriods,
  initialCompanyId,
  ownerTaxHref,
  sendsReturn,
}: {
  slug: string
  initialPeriods: FiscalPeriod[]
  initialCompanyId: string | null
  ownerTaxHref: string | null
  sendsReturn: boolean
}) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { company } = useCompany()
  const t = useTranslations('reports')
  const tNav = useTranslations('nav')

  // A drill-down arrives with the clicked report's window and dimension
  // filter in the URL (lib/reports/report-drilldown.ts), and a report reached
  // by back, reload or a second window with its own. Read once: after that
  // the page's own controls own the state, and the effect below writes it back.
  const [fromUrl] = useState(() => parseDrilldownParams(searchParams))
  // The year is app-wide context (the sidebar). The year the URL's window
  // lies in opens instead of it, and the sidebar follows that year for this
  // visit, never persisted: a link to last year's report is not a pick.
  const [urlPeriod] = useState(() =>
    initialCompanyId === company?.id
      ? periodForWindow(prepareFiscalPeriods(initialPeriods, true), fromUrl.range)
      : null,
  )
  const scope = useFiscalScope({ allowAll: false, hideFuture: true })
  const [urlYearAdopted, setUrlYearAdopted] = useState(!urlPeriod)
  useEffect(() => {
    if (!scope.ready || urlYearAdopted || !urlPeriod) return
    setUrlYearAdopted(true)
    if (scope.periodId !== urlPeriod.id) scope.followPeriodId(urlPeriod.id)
  }, [scope, urlYearAdopted, urlPeriod])
  const shownPeriod = urlYearAdopted ? scope.period : urlPeriod
  const selectedPeriod = shownPeriod?.id ?? ''
  const selectedPeriodBounds = useMemo(
    () => (shownPeriod ? { start: shownPeriod.period_start, end: shownPeriod.period_end } : null),
    [shownPeriod],
  )
  const [dateRange, setDateRange] = useState<DateRangeValue>({})
  const severalDimensionValues = SEVERAL_DIMENSION_VALUES_SLUGS.has(slug)
  const [dimensionFilter, setDimensionFilter] = useState<DimensionFilterValue | null>(() =>
    DIMENSION_FILTER_SLUGS.has(slug) && fromUrl.dimension && (severalDimensionValues || fromUrl.dimension.codes.length === 1)
      ? fromUrl.dimension
      : null,
  )
  // The budget the report compares with (accounted#134): a year's own, so it
  // resets with the year.
  const [budgetId, setBudgetId] = useState<string | null>(null)
  // Another year starts on its own default range and budget (adjusting state
  // during render, not in an effect).
  const [rangeYear, setRangeYear] = useState(selectedPeriod)
  if (selectedPeriod !== rangeYear) {
    setRangeYear(selectedPeriod)
    if (rangeYear) {
      setDateRange({})
      setBudgetId(null)
    }
  }
  const isReady = scope.ready

  // The resultatrapport reads one period or the year per month, the view
  // first in its toolbar and remembered per company. The per-month view
  // always covers the whole year: it has no period picker and no budget.
  const resultView = useResultatrapportView(slug === 'resultatrapport' ? company?.id : null)
  const showView = slug === 'resultatrapport' && !!selectedPeriod
  const monthView = slug === 'resultatrapport' && resultView.view === 'months'
  const shownRange = monthView ? WHOLE_YEAR : dateRange

  const report = getReport(slug)
  // The nav names Rapporter, so no back link over the title, and the period
  // presets and the dimension picker share one row.
  const showRange = DATE_RANGE_SLUGS.has(slug) && !!selectedPeriodBounds && !monthView
  const showDim = DIMENSION_FILTER_SLUGS.has(slug) && !!selectedPeriod
  const showBudget = BUDGET_SLUGS.has(slug) && !!selectedPeriod && !monthView
  // Calendar (VAT family) and param-less reports don't need a fiscal period.
  const isPeriodless = report?.params === 'calendar' || report?.params === 'none'
  // Nav-promoted pages (Momsdeklaration) drop the library chrome: no back
  // link, no shell fiscal-year selector - the view owns its period controls.
  const isStandalone = !!report?.standalone
  const reportName = report ? t(report.labelKey) : slug
  const menuLabelKey = MENU_REPORT_LABEL_KEYS[slug]
  // What the figures cover: the picked date range inside the fiscal year, else
  // the whole year. Printed under the title, where the pickers are hidden.
  const printPeriod =
    !isPeriodless && selectedPeriodBounds
      ? {
          start: shownRange.fromDate ?? selectedPeriodBounds.start,
          end: shownRange.toDate ?? selectedPeriodBounds.end,
        }
      : null
  const accountFilter = searchParams.get('account')

  const isEnskildFirma = isEntityType(company?.entity_type) && filesIncomeReturn(company.entity_type) === 'NE'
  const filesInk2 = isEntityType(company?.entity_type) && usesInk2(company.entity_type)
  const filesInk3 = isEntityType(company?.entity_type) && filesIncomeReturn(company.entity_type) === 'INK3'

  // What the figures cover. Written with both bounds even for the whole year,
  // so a page opening on it does not fall back to its own remembered preset.
  const windowFrom = isPeriodless ? undefined : (dateRange.fromDate ?? selectedPeriodBounds?.start)
  const windowTo = isPeriodless ? undefined : (dateRange.toDate ?? selectedPeriodBounds?.end)
  const shownDimension = showDim ? dimensionFilter : null

  // The report's window and filter live in its URL as well (crm#1279), so the
  // browser's back button, a reload or a second window opens on exactly this
  // report. replaceState, not a navigation: a filter change is not a step to
  // go back through, and it needs no server round trip.
  useEffect(() => {
    // The per-month view has no window of its own: the URL keeps the one the
    // period view opens on.
    if (monthView || !windowFrom || !windowTo) return
    const params = new URLSearchParams(window.location.search)
    const next = withReportState(params, {
      fromDate: windowFrom,
      toDate: windowTo,
      dimension: shownDimension,
    })
    if (next.toString() !== params.toString()) {
      window.history.replaceState(null, '', `${window.location.pathname}?${next.toString()}`)
    }
  }, [monthView, windowFrom, windowTo, shownDimension])

  // Drilling from a report into the general ledger is a route change, so the
  // account lands in the URL and the browser back button returns to the
  // report. The window and the dimension filter ride along: they are what the
  // clicked amount covers. The href also backs a real link on every row, so
  // the account opens in a new tab or window the browser's way.
  const accountDrilldown: AccountDrilldown = {
    href: (accountNumber) =>
      huvudbokDrilldownHref(accountNumber, {
        fromDate: windowFrom,
        toDate: windowTo,
        dimension: shownDimension,
      }),
    navigate: (href) => router.push(href),
  }

  return (
    <div className="space-y-8">
      {/* Standalone pages (Momsdeklaration) render their own PageHeader so
          the primary action can live on the title row; the view receives the
          title via pageTitle instead. */}
      {!isStandalone && (
        <PageHeader
          // A report with its own menu row says what the row says and has no
          // parent (design.md convention 2); the others sit under the library.
          // On paper the title is the document heading, so it prints the
          // report's own name (Resultatrapport, Balansrapport) as before.
          title={
            menuLabelKey ? (
              <>
                <span className="print:hidden">{tNav(menuLabelKey)}</span>
                <span className="hidden print:inline">{reportName}</span>
              </>
            ) : (
              reportName
            )
          }
          parent={
            menuLabelKey
              ? undefined
              : YEAR_END_DECLARATION_SLUGS.has(slug)
                ? { label: tNav('v2_closing'), href: '/bookkeeping/year-end' }
                : { label: tNav('v3_more_reports'), href: '/reports' }
          }
          // Page help behind a "?" (UI-migration convention 7): the report
          // bodies carry no instructional copy in the page flow.
          help={
            slug === 'ink2-declaration' && filesInk2 ? (
              <HelpPopover>
                <Ink2FilingHelp sendsReturn={sendsReturn} />
              </HelpPopover>
            ) : slug === 'ne-declaration' && isEnskildFirma ? (
              <HelpPopover>
                <NeFilingHelp />
              </HelpPopover>
            ) : slug === 'vat-registration' ? (
              <HelpPopover>
                <p>{t('help_vat_registration')}</p>
              </HelpPopover>
            ) : undefined
          }
          // The report's Exportera is a page-level action: ReportExportMenu
          // portals into this slot at the top bar's right end (V7 reports).
          action={<div id={REPORT_TOOLBAR_SLOT_ID} className="flex items-center justify-end gap-2 print:hidden" />}
        />
      )}
      {!isStandalone && <ReportPrintHeader period={printPeriod} />}

      {/* One toolbar row per report: its pickers. A report with no filter
          renders no row, which would still take the stack's gap. */}
      {(showView || showRange || showDim || showBudget) && (
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          {showView && (
            <SegmentedControl<ResultatrapportViewChoice>
              className="print:hidden"
              aria-label={t('resultatrapport_view_label')}
              value={resultView.view}
              onChange={resultView.setView}
              options={[
                { value: 'period', label: t('resultatrapport_view_period') },
                { value: 'months', label: t('resultatrapport_view_months') },
              ]}
            />
          )}
          {showRange && selectedPeriodBounds && (
            <ReportDateRange
              // The print header states the range on paper.
              className="print:hidden"
              periodStart={selectedPeriodBounds.start}
              periodEnd={selectedPeriodBounds.end}
              value={dateRange}
              onChange={setDateRange}
              initialValue={fromUrl.range}
              defaultPreset={report?.defaultRange}
              storageKeyPrefix={report?.defaultRange ? `Accounted:report-range-preset:${slug}:` : undefined}
            />
          )}
          {showDim && (
            <DimensionFilter value={dimensionFilter} onChange={setDimensionFilter} multiple={severalDimensionValues} />
          )}
          {showBudget && <BudgetPicker periodId={selectedPeriod} value={budgetId} onChange={setBudgetId} />}
          {/* A report's own quick filters, search and facts portal in here
              (REPORT_FILTER_SLOT_ID). It is as wide as what it holds and grows
              into the rest of the row, so when that does not fit beside the
              pickers it moves to a line of its own instead of overflowing. */}
          <div id={REPORT_FILTER_SLOT_ID} className="flex min-w-0 grow flex-wrap items-center gap-x-2 gap-y-3 print:hidden" />
        </div>
      )}

      {(!isReady && !isPeriodless) || (slug === 'resultatrapport' && !resultView.ready) ? (
        <ReportBodyLoading />
      ) : isPeriodless || selectedPeriod ? (
        <FocusedView
          slug={slug}
          // The standalone page's top bar says what its menu row says (Moms).
          reportName={slug === 'vat-declaration' ? tNav('vat_declaration') : reportName}
          periodId={selectedPeriod}
          dateRange={shownRange}
          dimensionFilter={dimensionFilter}
          budgetId={showBudget ? budgetId : null}
          resultView={resultView.view}
          accountFilter={accountFilter}
          isEnskildFirma={isEnskildFirma}
          filesInk2={filesInk2}
          filesInk3={filesInk3}
          drilldown={accountDrilldown}
          ownerTaxHref={ownerTaxHref}
          sendsReturn={sendsReturn}
        />
      ) : (
        <EmptyNoFiscalYear />
      )}
    </div>
  )
}

function FocusedView({
  slug,
  reportName,
  periodId,
  dateRange,
  dimensionFilter,
  budgetId,
  accountFilter,
  isEnskildFirma,
  filesInk2,
  filesInk3,
  drilldown,
  resultView,
  ownerTaxHref,
  sendsReturn,
}: {
  slug: string
  reportName: string
  periodId: string
  dateRange: DateRangeValue
  dimensionFilter: DimensionFilterValue | null
  budgetId: string | null
  accountFilter: string | null
  isEnskildFirma: boolean
  filesInk2: boolean
  filesInk3: boolean
  drilldown: AccountDrilldown
  resultView: ResultatrapportViewChoice
  /** Where the owner's K10 underlag lives (Bolaget › Ägarskatt), when the company has it. */
  ownerTaxHref: string | null
  sendsReturn: boolean
}) {
  // A report over several dimension values has no drill-down: the huvudbok
  // shows one value's lines, which would not add up to the clicked sum.
  const filteredDrilldown = dimensionFilter && dimensionFilter.codes.length > 1 ? undefined : drilldown
  switch (slug) {
    case 'resultatrapport':
      if (resultView === 'months') {
        return <ResultatrapportMonthsView periodId={periodId} dimensionFilter={dimensionFilter} />
      }
      return <ResultatrapportView periodId={periodId} dateRange={dateRange} dimensionFilter={dimensionFilter} budgetId={budgetId} drilldown={filteredDrilldown} />
    case 'dimension-pnl':
      return <DimensionPnlView periodId={periodId} dateRange={dateRange} budgetId={budgetId} />
    case 'dimension-cross':
      return <DimensionCrossView periodId={periodId} dateRange={dateRange} />
    case 'balansrapport':
      return <BalansrapportView periodId={periodId} dateRange={dateRange} drilldown={drilldown} />
    case 'trial-balance':
      return <TrialBalanceView periodId={periodId} dateRange={dateRange} drilldown={drilldown} />
    case 'income-statement':
      return <IncomeStatementView periodId={periodId} dateRange={dateRange} dimensionFilter={dimensionFilter} drilldown={filteredDrilldown} />
    case 'balance-sheet':
      return <BalanceSheetView periodId={periodId} dateRange={dateRange} drilldown={drilldown} />
    case 'vat-declaration':
      return <VatDeclarationView pageTitle={reportName} />
    case 'periodisk-sammanstallning':
      return <PeriodiskSammanstallningView />
    case 'oss-underlag':
      return <OssUnderlagView />
    case 'vat-registration':
      return <VatRegistrationReportView />
    case 'ne-declaration':
      return isEnskildFirma ? <NEDeclarationView periodId={periodId} /> : <ReportNotApplicable />
    case 'ink2-declaration':
      return filesInk2 ? <INK2DeclarationView key={periodId} periodId={periodId} ownerTaxHref={ownerTaxHref} sendsReturn={sendsReturn} /> : <ReportNotApplicable />
    case 'ink3-declaration':
      return filesInk3 ? <INK3UnderlagView key={periodId} periodId={periodId} sendsReturn={sendsReturn} /> : <ReportNotApplicable />
    case 'huvudbok':
      return <GeneralLedgerView periodId={periodId} initialAccountFilter={accountFilter} dimensionFilter={dimensionFilter} dateRange={dateRange} />
    case 'grundbok':
      return <JournalRegisterView periodId={periodId} />
    case 'kundreskontra':
      return <ARLedgerView periodId={periodId} />
    case 'supplier-ledger':
      return <SupplierLedgerView periodId={periodId} />
    case 'behandlingshistorik':
      return <BehandlingshistorikView periodId={periodId} dateRange={dateRange} />
    case 'bokslutsbilagor':
      return <BokslutsbilagorView key={periodId} periodId={periodId} />
    case 'systemdokumentation':
      return <SystemdokumentationView key={periodId} periodId={periodId} />
    case 'semesterskuld':
      return <SemesterskuldView key={periodId} periodId={periodId} />
    case 'lonejournal':
      return <LonejournalView />
    default:
      return null
  }
}

export function FocusedReport({
  slug,
  initialPeriods,
  initialCompanyId,
  ownerTaxHref = null,
  sendsReturn = false,
}: {
  slug: string
  initialPeriods: FiscalPeriod[]
  initialCompanyId: string | null
  /** The INK2 page's link to the owner's K10 underlag; null where the company has no Ägarskatt. */
  ownerTaxHref?: string | null
  /** The INK2 and INK3 pages can send the return to Skatteverket (incomeTaxApiAvailable). */
  sendsReturn?: boolean
}) {
  return (
    <Suspense fallback={<div className="space-y-8" />}>
      <FocusedReportInner
        slug={slug}
        initialPeriods={initialPeriods}
        initialCompanyId={initialCompanyId}
        ownerTaxHref={ownerTaxHref}
        sendsReturn={sendsReturn}
      />
    </Suspense>
  )
}

/**
 * A declaration this company's legal form does not file (INK2 for an enskild
 * firma, NE for an aktiebolag), reached by its address: said in the page
 * instead of an empty body under the title.
 */
function ReportNotApplicable() {
  const t = useTranslations('reports')
  return (
    <EmptyState
      title={t('not_applicable_title')}
      description={t('not_applicable_description')}
      secondaryActionLabel={t('not_applicable_back')}
      secondaryActionHref="/reports"
    />
  )
}
