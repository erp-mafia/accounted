'use client'

import { Fragment, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { useEnterClient } from '@/components/byra/use-enter-client'
import { ChevronLeftIcon, ChevronRightIcon, ClockIcon, UsersIcon } from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { LIST_BLEED_CLASS, QUIET_LINK_CLASS, TD_CLASS, TH_CLASS, TOTAL_TD_CLASS } from '@/components/ui/dry-table'
import { EmptyState } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { RowFailure } from '@/components/ui/row-failure'
import { pressRowLink } from '@/components/ui/row-press'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { useToast } from '@/components/ui/use-toast'
import { useCompany } from '@/contexts/CompanyContext'
import { formatHours, sumHours } from '@/lib/byra/time/hours'
import type { InvoicingClient } from '@/lib/byra/time/invoicing/load'
import type { AgreementListRow, InvoicedRow, TimeInvoicingPageData, TimeInvoicingReady } from '@/lib/byra/time/invoicing/page'
import { addMonthsIso } from '@/lib/dates/iso'
import { invoiceRowStatus } from '@/lib/invoices/status-display'
import { sumOre } from '@/lib/money'
import { cn, formatAmount, formatDate, formatMonth } from '@/lib/utils'
import { AgreementDialog } from './AgreementDialog'
import { priceText } from './price-text'
import { ReviewDialog } from './ReviewDialog'
import { InvoicingSettingsDialog, InvoicingSetup } from './SettingsForm'
import { useInvoicingCalls } from './use-invoicing-calls'
import { useAgreementWords } from './words'

type Tab = 'open' | 'invoiced' | 'agreements'
const NUMBER = 'text-right tabular-nums'
/** A column a phone leaves out. */
const WIDE = 'hidden sm:table-cell'
const ROW = 'cursor-pointer transition-colors duration-150 hover:bg-secondary/35'
/** The button that names a row and answers for the whole of it (row-press.ts). */
const ROW_LINK = 'max-w-full truncate text-left font-medium text-foreground'

/** A draft can be made of the client as it stands: a price for every hour, and someone to send it to. */
const isReady = (client: InvoicingClient) =>
  client.bill.lines.length > 0 && client.bill.unpriced.length === 0 && (client.customer !== null || client.customer_can_be_created)

/**
 * Fakturera tid in the byrå cockpit: what each client is to be invoiced for
 * the hours worked, the invoices made of them, and what each client pays.
 */
export function TimeInvoicingView({ data, startOnAgreements = false }: { data: TimeInvoicingPageData; startOnAgreements?: boolean }) {
  const t = useTranslations('byra_time_invoicing')
  const locale = useLocale()
  const { addCompanyHref } = useCompany()
  const { ready, settings } = data
  const company = data.companies.find((option) => option.id === settings?.company_id)

  return (
    <div className="space-y-8">
      {ready && settings ? (
        <ReadyView data={data} ready={ready} companyId={settings.company_id} companyName={company?.name ?? ''} startTab={startOnAgreements ? 'agreements' : 'open'} />
      ) : (
        <>
          <PageHeader title={t('title')} help={<HelpPopover>{t('help')}</HelpPopover>} parent={{ label: t('parent'), href: '/byra/time' }} />
          {data.refusal ? (
            <AttnLine>{locale === 'en' ? data.refusal.messageEn : data.refusal.messageSv}</AttnLine>
          ) : data.companies.length === 0 ? (
            <EmptyState icon={UsersIcon} title={t('no_company_title')} description={t('no_company_description')} actionLabel={t('no_company_action')} actionHref={addCompanyHref} />
          ) : (
            <InvoicingSetup companies={data.companies} settings={settings} />
          )}
        </>
      )}
    </div>
  )
}

interface ReadyViewProps {
  data: TimeInvoicingPageData
  ready: TimeInvoicingReady
  companyId: string
  companyName: string
  startTab: Tab
}

function ReadyView({ data, ready, companyId, companyName, startTab }: ReadyViewProps) {
  const t = useTranslations('byra_time_invoicing')
  const locale = useLocale()
  const router = useRouter()
  const { toast } = useToast()
  const { createDrafts, refusalOf } = useInvoicingCalls()
  const [navigating, startNavigation] = useTransition()
  const [tab, setTab] = useState<Tab>(startTab)
  const [creating, setCreating] = useState(false)
  /** Why a client got no draft, by its row; `all` when the call itself failed. */
  const [refusals, setRefusals] = useState<ReadonlyMap<string, string>>(new Map())
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Each open is a session of its own, so a dialog closing never shows the next one's client.
  const [review, setReview] = useState<{ open: boolean; session: number; client: InvoicingClient | null }>({ open: false, session: 0, client: null })
  const [agreement, setAgreement] = useState<{ open: boolean; session: number; row: AgreementListRow | null }>({ open: false, session: 0, row: null })

  const toCreate = ready.clients.filter(isReady)
  const openReview = (client: InvoicingClient) => setReview((prev) => ({ open: true, session: prev.session + 1, client }))
  const openAgreement = (row: AgreementListRow | undefined) => row && setAgreement((prev) => ({ open: true, session: prev.session + 1, row }))
  const goToMonth = (day: string) => startNavigation(() => router.push(`/byra/time/invoicing?month=${day.slice(0, 7)}`, { scroll: false }))

  async function createAll() {
    setCreating(true)
    setRefusals(new Map())
    const answer = await createDrafts(
      data.through,
      toCreate.map((client) => ({
        ...(client.company_id ? { company_id: client.company_id } : { client_name: client.client_name }),
        expected_amount: client.bill.amount,
      })),
    )
    setCreating(false)
    if (answer.failure !== null) return setRefusals(new Map([['all', answer.failure]]))
    const made = answer.data.clients.filter((client) => client.status === 'created')
    setRefusals(
      new Map(
        answer.data.clients.flatMap((client) => {
          const reason = refusalOf(client)
          const row = toCreate.find((one) => (client.company_id ? one.company_id === client.company_id : one.client_name === client.client_name))
          return reason && row ? [[row.key, reason] as const] : []
        }),
      ),
    )
    if (made.length > 0) toast({ title: t('created_toast', { count: made.length }) })
    router.refresh()
    if (made.length === toCreate.length) setTab('invoiced')
  }

  return (
    <>
      <PageHeader
        title={t('title')}
        help={<HelpPopover>{t('help')}</HelpPopover>}
        parent={{ label: t('parent'), href: '/byra/time' }}
        action={
          tab === 'open' && toCreate.length > 0 ? (
            <Button size="toolbar" loading={creating} onClick={() => void createAll()}>
              {t('create', { count: toCreate.length })}
            </Button>
          ) : undefined
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl<Tab>
          value={tab}
          onChange={setTab}
          options={[
            { value: 'open', label: t('tab_open') },
            { value: 'invoiced', label: t('tab_invoiced') },
            { value: 'agreements', label: t('tab_agreements') },
          ]}
          aria-label={t('tab_label')}
        />
        {tab === 'open' && (
          <div className="flex items-center gap-1">
            <Button size="icon-toolbar" variant="ghost" aria-label={t('prev_month')} onClick={() => goToMonth(addMonthsIso(`${data.through.slice(0, 7)}-01`, -1))}>
              <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
            </Button>
            <span className="whitespace-nowrap px-1 text-sm font-medium text-foreground first-letter:uppercase">{t('through', { month: formatMonth(data.through, locale, { year: true }) })}</span>
            <Button size="icon-toolbar" variant="ghost" aria-label={t('next_month')} disabled={data.isThisMonth} onClick={() => goToMonth(addMonthsIso(`${data.through.slice(0, 7)}-01`, 1))}>
              <ChevronRightIcon className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>

      <div className={cn('space-y-4 transition-opacity duration-150', navigating && 'opacity-60')}>
        {tab === 'open' && (
          <>
            <RowFailure>{refusals.get('all')}</RowFailure>
            <OpenTable clients={ready.clients} firmRate={ready.prices.default_hourly_rate} refusals={refusals} onOpen={openReview} />
            {ready.clients.length > 0 && <p className="text-sm text-muted-foreground">{t('drafts_land', { company: companyName })}</p>}
          </>
        )}
        {tab === 'invoiced' && <InvoicedTable rows={ready.invoiced} today={data.today} companyId={companyId} />}
        {tab === 'agreements' && (
          <>
            <p className="text-sm text-muted-foreground">
              {ready.prices.default_hourly_rate === null
                ? t('firm_line_no_rate', { company: companyName })
                : t('firm_line', { company: companyName, rate: priceText(ready.prices.default_hourly_rate) })}{' '}
              <button type="button" className={QUIET_LINK_CLASS} onClick={() => setSettingsOpen(true)}>
                {t('change')}
              </button>
            </p>
            <AgreementTable rows={ready.agreements} firmRate={ready.prices.default_hourly_rate} onOpen={openAgreement} />
          </>
        )}
      </div>

      <ReviewDialog
        open={review.open}
        onOpenChange={(open) => setReview((prev) => ({ ...prev, open }))}
        session={review.session}
        // As the page last read it, so a refused draft is tried again on what is there now.
        client={ready.clients.find((client) => client.key === review.client?.key) ?? review.client}
        ready={ready}
        through={data.through}
        companyName={companyName}
        onAgreement={(client) => {
          setReview((prev) => ({ ...prev, open: false }))
          openAgreement(ready.agreements.find((row) => row.key === client.key))
        }}
        onDone={(message) => {
          if (message) toast({ title: message })
          setRefusals(new Map())
          router.refresh()
        }}
      />
      <AgreementDialog
        open={agreement.open}
        onOpenChange={(open) => setAgreement((prev) => ({ ...prev, open }))}
        session={agreement.session}
        row={agreement.row}
        firm={ready}
        companyName={companyName}
      />
      <InvoicingSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} companies={data.companies} settings={data.settings} />
    </>
  )
}

function OpenTable({ clients, firmRate, refusals, onOpen }: { clients: InvoicingClient[]; firmRate: number | null; refusals: ReadonlyMap<string, string>; onOpen: (client: InvoicingClient) => void }) {
  const t = useTranslations('byra_time_invoicing')
  const locale = useLocale()
  const wordsOf = useAgreementWords()
  if (clients.length === 0) return <EmptyState icon={ClockIcon} tone="done" title={t('empty_open_title')} description={t('empty_open_description')} />

  const value = clients.some((client) => client.bill.value === null) ? null : sumOre(clients.map((client) => client.bill.value ?? 0))
  return (
    <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
      <table className="w-full text-sm">
        <thead>
          <tr>
            <th className={TH_CLASS} scope="col">{t('col_client')}</th>
            <th className={cn(TH_CLASS, WIDE)} scope="col">{t('col_agreement')}</th>
            <th className={cn(TH_CLASS, NUMBER)} scope="col">{t('col_hours')}</th>
            <th className={cn(TH_CLASS, NUMBER, WIDE)} scope="col">{t('col_value')}</th>
            <th className={cn(TH_CLASS, NUMBER)} scope="col">{t('col_to_invoice')}</th>
          </tr>
        </thead>
        <tbody className="stagger-enter">
          {clients.map((client) => {
            const { bill } = client
            const refusal = refusals.get(client.key)
            const problem = bill.unpriced.length > 0 ? t('chip_no_price') : bill.lines.length > 0 && !client.customer && !client.customer_can_be_created ? t('chip_no_customer') : null
            return (
              <Fragment key={client.key}>
                <tr className={ROW} onClick={pressRowLink}>
                  <td className={cn(TD_CLASS, 'max-w-36 sm:max-w-56', refusal && 'border-b-0')} data-ph-mask="">
                    <button type="button" data-row-link="" className={ROW_LINK} onClick={() => onOpen(client)}>
                      {client.client_name}
                    </button>
                    <span className="block truncate text-xs text-muted-foreground sm:hidden">{wordsOf(client.agreement, firmRate)}</span>
                  </td>
                  <td className={cn(TD_CLASS, WIDE, 'max-w-64 truncate text-muted-foreground', refusal && 'border-b-0')}>{wordsOf(client.agreement, firmRate)}</td>
                  <td className={cn(TD_CLASS, NUMBER, refusal && 'border-b-0')}>{bill.hours > 0 ? formatHours(bill.hours, locale) : ''}</td>
                  <td className={cn(TD_CLASS, NUMBER, WIDE, 'text-muted-foreground', refusal && 'border-b-0')}>{bill.value !== null && bill.hours > 0 ? formatAmount(bill.value) : ''}</td>
                  <td className={cn(TD_CLASS, NUMBER, 'sm:whitespace-nowrap', refusal && 'border-b-0')}>
                    {problem && (
                      <Badge variant="warning" className={cn(bill.lines.length > 0 && 'mr-2')}>
                        {problem}
                      </Badge>
                    )}
                    {bill.lines.length > 0 ? (
                      <span className="font-medium text-foreground">{formatAmount(bill.amount)}</span>
                    ) : bill.waiting && !problem ? (
                      <span className="text-muted-foreground">{t.rich('waits_until', {
                          hours: formatHours(bill.waiting.hours, locale),
                          day: formatDate(bill.waiting.until),
                          together: (chunks) => <span className="whitespace-nowrap">{chunks}</span>,
                        })}</span>
                    ) : null}
                  </td>
                </tr>
                {refusal && (
                  <tr>
                    <td colSpan={5} className="border-b-hairline px-2 pb-2">
                      <RowFailure>{refusal}</RowFailure>
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" className={cn(TOTAL_TD_CLASS, 'px-2 text-left')}>{t('total_excl_vat')}</th>
            <td className={cn(TOTAL_TD_CLASS, WIDE)} />
            <td className={cn(TOTAL_TD_CLASS, 'px-2 text-right')}>{formatHours(sumHours(clients.map((client) => client.bill.hours)), locale)}</td>
            <td className={cn(TOTAL_TD_CLASS, WIDE, 'px-2 text-right')}>{value === null ? '' : formatAmount(value)}</td>
            <td className={cn(TOTAL_TD_CLASS, 'px-2 text-right')}>{formatAmount(sumOre(clients.map((client) => client.bill.amount)))}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

function InvoicedTable({ rows, today, companyId }: { rows: InvoicedRow[]; today: string; companyId: string }) {
  const t = useTranslations('byra_time_invoicing')
  const tInvoices = useTranslations('invoices')
  const locale = useLocale()
  const { pendingId, enter } = useEnterClient()
  if (rows.length === 0) return <EmptyState icon={ClockIcon} title={t('empty_invoiced_title')} description={t('empty_invoiced_description')} />
  return (
    <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto', pendingId && 'pointer-events-none opacity-60')}>
      <table className="w-full text-sm">
        <thead>
          <tr>
            <th className={TH_CLASS} scope="col">{t('col_client')}</th>
            <th className={cn(TH_CLASS, WIDE)} scope="col">{t('col_invoice')}</th>
            <th className={cn(TH_CLASS, WIDE)} scope="col">{t('col_date')}</th>
            <th className={cn(TH_CLASS, NUMBER, WIDE)} scope="col">{t('col_hours')}</th>
            <th className={cn(TH_CLASS, NUMBER)} scope="col">{t('col_amount')}</th>
            <th className={TH_CLASS} scope="col">{t('col_status')}</th>
          </tr>
        </thead>
        <tbody className="stagger-enter">
          {rows.map((invoice) => {
            const status = invoiceRowStatus(invoice, today)
            const values = status.values && ('date' in status.values ? { date: formatDate(status.values.date) } : status.values)
            const label = status.labelKey ? tInvoices(status.labelKey, values) : invoice.status
            return (
              <tr key={invoice.id} className={ROW} onClick={pressRowLink}>
                <td className={cn(TD_CLASS, 'max-w-36 sm:max-w-56')} data-ph-mask="">
                  {/* The invoice lives in the firm's own company, which this opens. */}
                  <button type="button" data-row-link="" className={ROW_LINK} onClick={() => void enter(companyId, `/invoices/${invoice.id}`)}>
                    {invoice.customer_name}
                  </button>
                </td>
                <td className={cn(TD_CLASS, WIDE, 'tabular-nums')}>{invoice.invoice_number ?? ''}</td>
                <td className={cn(TD_CLASS, WIDE, 'date-figures')}>{formatDate(invoice.invoice_date)}</td>
                <td className={cn(TD_CLASS, NUMBER, WIDE)}>{invoice.hours > 0 ? formatHours(invoice.hours, locale) : ''}</td>
                <td className={cn(TD_CLASS, NUMBER)}>{formatAmount(invoice.subtotal)}</td>
                <td className={TD_CLASS}>{status.chip ? <Badge variant={status.chip}>{label}</Badge> : <span className="text-muted-foreground">{label}</span>}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function AgreementTable({ rows, firmRate, onOpen }: { rows: AgreementListRow[]; firmRate: number | null; onOpen: (row: AgreementListRow) => void }) {
  const t = useTranslations('byra_time_invoicing')
  const wordsOf = useAgreementWords()
  if (rows.length === 0) return <EmptyState icon={UsersIcon} title={t('empty_agreements_title')} description={t('empty_agreements_description')} />
  return (
    <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
      <table className="w-full text-sm">
        <thead>
          <tr>
            <th className={TH_CLASS} scope="col">{t('col_client')}</th>
            <th className={TH_CLASS} scope="col">{t('col_agreement')}</th>
          </tr>
        </thead>
        <tbody className="stagger-enter">
          {rows.map((row) => (
            <tr key={row.key} className={ROW} onClick={pressRowLink}>
              <td className={cn(TD_CLASS, 'max-w-56')} data-ph-mask="">
                <button type="button" data-row-link="" className={ROW_LINK} onClick={() => onOpen(row)}>
                  {row.client_name}
                </button>
              </td>
              <td className={cn(TD_CLASS, row.agreement ? 'text-foreground' : 'text-muted-foreground')}>
                {wordsOf(row.agreement, firmRate)}
                {row.agreement && row.agreement.activity_prices.length > 0 && <span className="text-muted-foreground"> · {t('own_prices', { count: row.agreement.activity_prices.length })}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
