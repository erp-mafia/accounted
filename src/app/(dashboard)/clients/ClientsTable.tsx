'use client'

import { useMemo, useRef, useState, Fragment } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ClientLinkDialog } from '@/components/client-link/ClientLinkDialog'
import { Cog6ToothIcon, PaperAirplaneIcon, SpinnerIcon } from '@/components/icons'
import { useEnterClient } from '@/components/byra/use-enter-client'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { cn, formatDate } from '@/lib/utils'
import { shortDate } from '@/lib/byra/tasks/format'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { FIELD_CLASS, TOOLBAR_FIELD_CLASS } from '@/components/ui/field-classes'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { TH_CLASS, TD_CLASS, HOVER_REVEAL_CLASS } from '@/components/ui/dry-table'
import { OpenOnParam } from '@/components/ui/open-on-param'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import {
  DEFAULT_CLIENT_SORT,
  filterClientRows,
  readClientSort,
  sortClientRowsBy,
  type ClientBankSwitch,
  type ClientOverviewRow,
  type ClientSort,
} from '@/lib/clients/aggregate'
import { createOrderedSave } from '@/lib/ui-state/ordered-save'
import { saveUiState } from '@/lib/ui-state/client'
import type { AttestQueue } from '@/lib/supplier-invoices/attest-queues'
import { CLIENT_NUMBER_MAX_LENGTH } from '@/lib/clients/client-number'
import { awaitsAssessment, CLIENTS_KYC_PARAM, type KycSummary } from '@/lib/clients/kyc-fields'
import { ClientKycDrawer, KycCell } from './ClientKyc'
import { ConnectCell } from './ClientConnect'
import type { ClientConnectCell } from '@/lib/clients/connect-link/overview'

/** The bank connection switch campaign as the page passes it: on with its deadline, or null. */
export interface BankSwitchCampaignView {
  deadline: string
  passed: boolean
}

interface ClientsTableProps {
  clients: ClientOverviewRow[]
  /** Null while the campaign is off: no column, no nudges. The column also stays away while no client has a switch left to make. */
  bankSwitchCampaign?: BankSwitchCampaignView | null
  /** The byrå's owners and admins edit the customer number and the client type in place; members only read them. */
  canEditClient?: boolean
  /** Owners and admins have Nytt klientbolag in the header; the empty list points members elsewhere. */
  canCreate?: boolean
  /**
   * The byrå's kundkännedom record in force per client (lib/clients/kyc.ts),
   * keyed by company id; a client without one is missing. Null when it could
   * not be read: the column stays away.
   */
  kyc?: Record<string, KycSummary> | null
  /** When each client last answered the byrå's question on its connect link: newer than its record, the assessment waits. */
  kycAnswered?: Record<string, string>
  /** The client /clients?kyc=<id> opens the kundkännedom of, when it is one of the list. */
  kycOpen?: string | null
  /** The page already has its one attention line: the list adds none. */
  attentionTaken?: boolean
  /**
   * Per client, whether the bank, Skatteverket and Kivra are connected and
   * how far the latest client connect link got (lib/clients/connect-link/
   * overview.ts). Null when it could not be read: the Kopplat column stays
   * away.
   */
  connect?: Record<string, ClientConnectCell> | null
  /** The person's stored order for the list (ui_state.client_sort); urgency when none. */
  initialSort?: ClientSort
}

const NO_ANSWERS: Record<string, string> = {}

/** Senast bokfört gives way on a narrow window, so Kopplat and Kundkännedom stay in view. */
const LAST_BOOKED_CLASS = 'hidden min-[1440px]:table-cell'

type NudgeTarget = { kind: 'one'; row: ClientOverviewRow } | { kind: 'all'; count: number }

/**
 * The cockpit client list (WL-14): dry-table, urgency-sorted server-side,
 * free-text filter client-side. Entering a client is the WL-09 soft switch:
 * sets the active company and lands DIRECTLY on the person's start page in
 * that company (Att göra unless they chose another) via performCompanySwitch
 * (one full-page load to the target, no bounce). The way back is the
 * Klienter nav entry, which needs no switch.
 *
 * Each row also opens that client's own settings (Företag, where Radera
 * företag lives for owners) through the same switch: the user menu's
 * Inställningar in the cockpit is the account's, never a company's, since
 * company settings are edited from inside the company (crm#1237).
 *
 * While the bank connection switch campaign is on and a client still has
 * the switch to make, a Bankkoppling column says where each client stands (a
 * chip only where the client deviates: byt senast, stoppad) and the byrå can
 * ask one client, or every client that has not switched, to connect the bank:
 * a mail to the client's own owners and admins (POST
 * /api/clients/bank-switch/remind), since the switch is signed with the
 * client's BankID, not the byrå's.
 *
 * The first column is the byrå's own customer number for each client
 * (crm#1279): owners and admins click it to set, change or clear it in place
 * (PUT /api/clients/:companyId/client-number), so a byrå fills its whole
 * list without entering any client; the filter matches it too. While no
 * client has a number the column stays away, and an owner or admin brings it
 * in by sorting on Kundnummer.
 *
 * The Typ column says which clients are year-end clients (årskunder) and which
 * are ongoing; owners and admins change it in place (PUT
 * /api/clients/:companyId/annual-client). A label only: it decides no access
 * and no price. A byrå member, who cannot change it, sees the column once a
 * client is a year-end client.
 *
 * Where any client attests its supplier invoices (the attest policy), two
 * columns say what waits on whom: Väntar på kund (invoices the client has not
 * attested) and Redo att betala (still owed and not held by the policy: what
 * the client's Att göra counts as to pay, less what Att göra shows as a failed
 * payment), each with the nearest due
 * date and the fallen-due ones marked. A count enters the client
 * on the supplier invoice list's matching tab. Same queues as the client's
 * own Att göra row (lib/supplier-invoices/attest-queues.ts).
 *
 * Who pays for each client's full access is chosen on Betalning
 * (the byrå's settings, /settings/byra-billing), not in this list.
 *
 * A Kundkännedom column says when the byrå last assessed each client under
 * the anti-money-laundering act, with a chip where the client has answered on
 * its link and the byrå's assessment is left, or the risk is high; it opens
 * the client's records and a new assessment in a drawer (ClientKyc.tsx),
 * without entering the client. The line above the list counts the ones that
 * wait and opens the first; saving one offers the next.
 *
 * The toolbar's Sortering puts the list in another order than urgency: by the
 * byrå's customer number (a byrå that numbers its clients in groups sees the
 * groups together) or by name. The choice is the person's, kept in
 * ui_state.client_sort for every byrå and device.
 */
export default function ClientsTable({ clients, bankSwitchCampaign = null, canEditClient = false, canCreate = false, kyc = null, kycAnswered = NO_ANSWERS, kycOpen = null, attentionTaken = false, connect = null, initialSort = DEFAULT_CLIENT_SORT }: ClientsTableProps) {
  const t = useTranslations('clients')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [query, setQuery] = useState('')
  const { pendingId, enter } = useEnterClient()
  const [nudge, setNudge] = useState<NudgeTarget | null>(null)
  const [kycTarget, setKycTarget] = useState<ClientOverviewRow | null>(null)
  const [connectTarget, setConnectTarget] = useState<ClientOverviewRow | null>(null)
  // A link sent on this page reads as sent at once, over the server-rendered cell.
  const [sentLinks, setSentLinks] = useState<Record<string, { at: string; asksKyc: boolean }>>({})
  // Records saved on this page, over the server-rendered ones.
  const [savedKyc, setSavedKyc] = useState<Record<string, KycSummary>>({})
  // Numbers saved on this page, over the server-rendered rows.
  const [savedNumbers, setSavedNumbers] = useState<Record<string, string | null>>({})
  // Client types saved on this page, the same way.
  const [savedAnnual, setSavedAnnual] = useState<Record<string, boolean>>({})
  // A client number or type that could not be saved says so under the client's row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [sort, setSort] = useState<ClientSort>(initialSort)
  // One save at a time, in choice order (lib/ui-state/ordered-save.ts): two
  // in flight could land in either order and leave the older choice stored.
  const [saveSort] = useState(() => createOrderedSave<ClientSort>((client_sort) => saveUiState({ client_sort })))

  const withSaved = useMemo(
    () =>
      clients.map((c) => ({
        ...c,
        clientNumber: c.companyId in savedNumbers ? savedNumbers[c.companyId]! : c.clientNumber,
        annualClient: savedAnnual[c.companyId] ?? c.annualClient,
      })),
    [clients, savedNumbers, savedAnnual],
  )
  const rows = useMemo(() => sortClientRowsBy(filterClientRows(withSaved, query), sort), [withSaved, query, sort])
  // A column of dashes says nothing: the number shows once a client has one,
  // or while the list is sorted on it, which is how an owner adds the first.
  const showClientNumber = withSaved.some((c) => c.clientNumber) || sort === 'client_number'
  const showType = canEditClient || withSaved.some((c) => c.annualClient)
  const notSwitched = useMemo(
    () => clients.filter((c) => c.bankSwitch?.state === 'pending' || c.bankSwitch?.state === 'stopped'),
    [clients],
  )
  const showBankSwitch = bankSwitchCampaign !== null && notSwitched.length > 0
  const showAttest = withSaved.some((c) => c.attest)
  const showKyc = kyc !== null
  const showConnect = connect !== null
  // While a client has the bank switch left, Senast bokfört, the deadline's
  // day and the end of a long deadline title give Bankkoppling its width up
  // to 1536 px; the title says the whole deadline.
  const lastBookedClass = showBankSwitch ? 'hidden 2xl:table-cell' : LAST_BOOKED_CLASS
  // Typ takes the width the deadline's day has below 1440 px.
  const deadlineDayClass = showBankSwitch ? '2xl:inline' : showType ? 'min-[1440px]:inline' : 'xl:inline'
  const columnCount = 6 + (showClientNumber ? 1 : 0) + (showType ? 1 : 0) + (showBankSwitch ? 1 : 0) + (showAttest ? 2 : 0) + (showKyc ? 1 : 0) + (showConnect ? 1 : 0)
  // A day in a narrow cell: "14 dec.", with the year only when it is another.
  const today = todayIsoStockholm()
  const day = (iso: string) => shortDate(iso, locale, today)

  const connectCell = (companyId: string) => {
    const cell = connect?.[companyId]
    return cell ? withSentLink(cell, sentLinks[companyId]) : null
  }
  const kycOf = (companyId: string) => savedKyc[companyId] ?? kyc?.[companyId] ?? null
  const kycReady = (companyId: string) => awaitsAssessment(kycAnswered[companyId], kycOf(companyId))
  /** The day a link that asks the client was sent, while it waits for the client. */
  const kycLinkOut = (companyId: string) => {
    const link = connectCell(companyId)?.link
    return link && link.asksKyc && !link.finishedAt && !link.expired ? link.sentAt : null
  }
  // In the list's own order, whatever it is filtered to: the line counts them all.
  const readyClients = showKyc ? sortClientRowsBy(withSaved, sort).filter((c) => kycReady(c.companyId)) : []
  const nextReady = readyClients.find((c) => c.companyId !== kycTarget?.companyId)

  const chooseSort = (value: string) => {
    const next = readClientSort(value)
    setSort(next)
    // A refused save is not put back: the order is cosmetic, and the next
    // choice stores it again.
    void saveSort(next, () => {})
  }

  /** Sends the reminder; answers why it failed (the confirm says it in its footer), null when sent. */
  async function sendNudge(target: NudgeTarget): Promise<string | null> {
    const res = await fetch('/api/clients/bank-switch/remind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target.kind === 'one' ? { company_id: target.row.companyId } : { all: true }),
    })
    const body = (await res.json().catch(() => ({}))) as { data?: { sent?: number; recently_sent?: number; recipients?: number }; error?: unknown }
    if (!res.ok || body.error) {
      return `${t('bank_switch_nudge_failed')}: ${getErrorMessage(body, { locale, statusCode: res.status })}`
    }
    if (target.kind === 'one') {
      toast({ title: t('bank_switch_nudge_sent', { client: target.row.name }) })
    } else {
      toast({ title: t('bank_switch_bulk_sent', { sent: body.data?.sent ?? 0, recent: body.data?.recently_sent ?? 0 }) })
    }
    return null
  }

  async function saveClientNumber(row: ClientOverviewRow, value: string | null): Promise<boolean> {
    clearRowFailure()
    try {
      const res = await fetch(`/api/clients/${row.companyId}/client-number`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_number: value }),
      })
      const body = (await res.json().catch(() => ({}))) as { data?: { client_number: string | null }; error?: unknown }
      if (!res.ok || body.error) {
        failRow(row.companyId, `${t('client_number_save_failed')}: ${getErrorMessage(body, { locale, statusCode: res.status })}`)
        return false
      }
      setSavedNumbers((prev) => ({ ...prev, [row.companyId]: body.data?.client_number ?? null }))
      return true
    } catch (error) {
      failRow(row.companyId, `${t('client_number_save_failed')}: ${getErrorMessage(error, { locale })}`)
      return false
    }
  }

  async function saveAnnual(row: ClientOverviewRow, annual: boolean): Promise<void> {
    clearRowFailure()
    try {
      const res = await fetch(`/api/clients/${row.companyId}/annual-client`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ annual }),
      })
      const body = (await res.json().catch(() => ({}))) as { data?: { annual: boolean }; error?: unknown }
      if (!res.ok || !body.data) {
        failRow(row.companyId, `${t('type_save_failed')}: ${getErrorMessage(body, { locale, statusCode: res.status })}`)
        return
      }
      const saved = body.data.annual
      setSavedAnnual((prev) => ({ ...prev, [row.companyId]: saved }))
    } catch (error) {
      failRow(row.companyId, `${t('type_save_failed')}: ${getErrorMessage(error, { locale })}`)
    }
  }

  if (clients.length === 0) {
    return <EmptyState title={canCreate ? t('empty') : t('empty_member')} />
  }

  return (
    <div className="space-y-4">
      {!attentionTaken && readyClients[0] && (
        <AttnLine tone="info" action={{ label: t('kyc_ready_action'), onClick: () => setKycTarget(readyClients[0]!) }}>
          {t('kyc_ready_line', { count: readyClients.length })}
        </AttnLine>
      )}
      {showKyc && kycOpen && (
        <OpenOnParam param={CLIENTS_KYC_PARAM} onOpen={() => setKycTarget(clients.find((c) => c.companyId === kycOpen) ?? null)} />
      )}
      {/* Toolbar: the bulk action first, search at the right end (V7 list toolbars). */}
      <div className="flex flex-wrap items-center gap-2">
        {showBankSwitch && (
          <Button variant="outline" size="toolbar" onClick={() => setNudge({ kind: 'all', count: notSwitched.length })}>
            <PaperAirplaneIcon className="h-4 w-4" />
            {t('bank_switch_bulk', { count: notSwitched.length })}
          </Button>
        )}
        <Select value={sort} onValueChange={chooseSort}>
          <SelectTrigger className={TOOLBAR_FIELD_CLASS} aria-label={t('sort_label')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="urgent">{t('sort_urgent')}</SelectItem>
            {/* Offered where the column shows: without numbers it would read as by name. */}
            {(canEditClient || showClientNumber) && (
              <SelectItem value="client_number">{t('sort_client_number')}</SelectItem>
            )}
            <SelectItem value="name">{t('sort_name')}</SelectItem>
          </SelectContent>
        </Select>
        <ToolbarSearch
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('filter_placeholder')}
          aria-label={t('filter_placeholder')}
          containerClassName={TOOLBAR_SEARCH_END_CLASS}
        />
      </div>

      <ClientCards rows={rows} pendingId={pendingId} onEnter={(companyId) => void enter(companyId)} day={day} onClear={() => setQuery('')} />

      <div className="-mx-2 hidden overflow-x-auto md:block">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              {showClientNumber && <th className={cn(TH_CLASS, 'hidden md:table-cell')}>{t('col_client_number')}</th>}
              <th className={TH_CLASS}>{t('col_company')}</th>
              {showType && <th className={TH_CLASS}>{t('col_type')}</th>}
              <th className={cn(TH_CLASS, 'text-right')}>{t('col_unbooked')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('col_inbox')}</th>
              {showAttest && <th className={TH_CLASS}>{t('col_attest_waiting')}</th>}
              {showAttest && <th className={TH_CLASS}>{t('col_attest_ready')}</th>}
              <th className={TH_CLASS}>{t('col_next_deadline')}</th>
              <th className={cn(TH_CLASS, lastBookedClass)}>{t('col_last_booked')}</th>
              {showConnect && <th className={TH_CLASS}>{t('col_connect')}</th>}
              {showKyc && <th className={TH_CLASS}>{t('col_kyc')}</th>}
              {showBankSwitch && <th className={TH_CLASS}>{t('col_bank_switch')}</th>}
              <th className={TH_CLASS}>
                <span className="sr-only">{t('col_actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {rows.length === 0 && (
              <tr>
                <td className={cn(TD_CLASS, 'text-muted-foreground')} colSpan={columnCount}>
                  <span className="flex flex-wrap items-center gap-x-3">
                    <span>{t('no_matches')}</span>
                    <Button variant="link" onClick={() => setQuery('')}>
                      {tCommon('clear_search')}
                    </Button>
                  </span>
                </td>
              </tr>
            )}
            {rows.map((row) => (
              <Fragment key={row.companyId}>
                <tr
                  onClick={() => void enter(row.companyId)}
                  className={cn(
                    'group cursor-pointer transition-colors duration-150 hover:bg-secondary/35',
                    pendingId && pendingId !== row.companyId && 'opacity-50',
                  )}
                >
                  {showClientNumber && (
                    <td
                      className={cn(TD_CLASS, 'hidden whitespace-nowrap md:table-cell')}
                      // The cell edits the number; a near miss must not enter the client.
                      onClick={canEditClient ? (e) => e.stopPropagation() : undefined}
                    >
                      <ClientNumberCell
                        value={row.clientNumber}
                        canEdit={canEditClient}
                        editLabel={t('client_number_edit_aria', { client: row.name })}
                        onSave={(value) => saveClientNumber(row, value)}
                      />
                    </td>
                  )}
                  <td className={TD_CLASS}>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        void enter(row.companyId)
                      }}
                      disabled={pendingId !== null}
                      title={row.orgNumber ? `${row.name}, ${row.orgNumber}` : row.name}
                      className="flex items-center gap-2 whitespace-nowrap text-left"
                    >
                      {/* A long name gives way on a narrow window, so what waits at the client stays in view beside it. */}
                      <span className="max-w-36 truncate font-medium text-foreground md:max-w-44 min-[1440px]:max-w-52 2xl:max-w-none">{row.name}</span>
                      {/* Only where every column has room; the filter matches it at any width. */}
                      {row.orgNumber && (
                        <span className="hidden text-xs text-muted-foreground tabular-nums 2xl:inline">
                          {row.orgNumber}
                        </span>
                      )}
                      {pendingId === row.companyId && (
                        <SpinnerIcon className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                      )}
                    </button>
                  </td>
                  {showType && (
                    <td
                      className={cn(TD_CLASS, 'whitespace-nowrap')}
                      // The cell changes the type; neither a near miss nor the menu's own clicks enter the client.
                      onClick={canEditClient ? (e) => e.stopPropagation() : undefined}
                    >
                      <ClientTypeCell
                        annual={row.annualClient}
                        canEdit={canEditClient}
                        clientName={row.name}
                        onSave={(annual) => saveAnnual(row, annual)}
                      />
                    </td>
                  )}
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>
                    {row.unbookedCount > 0 ? (
                      row.unbookedCount
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </td>
                  <td className={cn(TD_CLASS, 'text-right tabular-nums')}>
                    {row.inboxCount > 0 ? (
                      row.inboxCount
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </td>
                  {showAttest && (
                    <td className={TD_CLASS}>
                      <AttestQueueCell
                        value={row.attest ? row.attest.waiting : null}
                        disabled={pendingId !== null}
                        ariaLabel={t('attest_waiting_aria', { client: row.name })}
                        overdueLabel={(count: number) => t('attest_overdue', { count })}
                        onOpen={() => void enter(row.companyId, '/supplier-invoices?tab=registered')}
                      />
                    </td>
                  )}
                  {showAttest && (
                    <td className={TD_CLASS}>
                      <AttestQueueCell
                        value={row.attest ? row.attest.ready : null}
                        disabled={pendingId !== null}
                        ariaLabel={t('attest_ready_aria', { client: row.name })}
                        overdueLabel={(count: number) => t('attest_overdue', { count })}
                        onOpen={() => void enter(row.companyId, '/supplier-invoices?tab=to_pay')}
                      />
                    </td>
                  )}
                  <td className={TD_CLASS}>
                    {row.nextDeadline ? (
                      <span className="flex items-center gap-2" title={`${row.nextDeadline.title}, ${formatDate(row.nextDeadline.dueDate)}`}>
                        {/* Chips mark exceptions: only overdue/action_needed
                            deviate; an ordinary upcoming deadline is muted text. */}
                        {row.nextDeadline.urgency === 'overdue' && (
                          <Badge variant="destructive">{t('deadline_overdue')}</Badge>
                        )}
                        {row.nextDeadline.urgency === 'action_needed' && (
                          <Badge variant="warning">{t('deadline_action_needed')}</Badge>
                        )}
                        <span
                          className={cn(
                            'truncate',
                            row.nextDeadline.urgency === 'upcoming' && 'text-muted-foreground',
                            showBankSwitch && 'max-w-32 2xl:max-w-none',
                          )}
                        >
                          {row.nextDeadline.title}
                        </span>
                        {/* The chip says how it stands; the day itself where there is room. */}
                        <span className={cn('date-figures hidden text-muted-foreground', deadlineDayClass)}>{day(row.nextDeadline.dueDate)}</span>
                      </span>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </td>
                  <td className={cn(TD_CLASS, 'date-figures', lastBookedClass)}>
                    {row.lastBookedDate ? (
                      <span className="text-muted-foreground" title={formatDate(row.lastBookedDate)}>
                        {day(row.lastBookedDate)}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">{t('never_booked')}</span>
                    )}
                  </td>
                  {showConnect && (
                    <td className={TD_CLASS}>
                      {connectCell(row.companyId) ? (
                        <ConnectCell
                          cell={connectCell(row.companyId)!}
                          disabled={pendingId !== null}
                          clientName={row.name}
                          onOpen={() => setConnectTarget(row)}
                        />
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </td>
                  )}
                  {showKyc && (
                    <td className={TD_CLASS}>
                      <KycCell
                        summary={kycOf(row.companyId)}
                        progress={kycReady(row.companyId) ? 'ready' : kycLinkOut(row.companyId) ? 'waiting' : null}
                        disabled={pendingId !== null}
                        clientName={row.name}
                        onOpen={() => setKycTarget(row)}
                      />
                    </td>
                  )}
                  {showBankSwitch && (
                    <td className={TD_CLASS}>
                      <BankSwitchCell
                        value={row.bankSwitch ?? null}
                        onNudge={() => setNudge({ kind: 'one', row })}
                        nudgeLabel={t('bank_switch_nudge')}
                        day={day}
                        labels={{
                          done: t('bank_switch_done'),
                          fileImport: t('bank_switch_file_import'),
                          stopped: t('bank_switch_stopped'),
                          by: (date: string) => t('bank_switch_by', { date }),
                        }}
                      />
                    </td>
                  )}
                  <td className={cn(TD_CLASS, 'text-right')}>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      onClick={(e) => {
                        e.stopPropagation()
                        void enter(row.companyId, '/settings/company')
                      }}
                      disabled={pendingId !== null}
                      title={t('company_settings')}
                      aria-label={t('company_settings_aria', { client: row.name })}
                      className={cn(HOVER_REVEAL_CLASS, '-my-1')}
                    >
                      <Cog6ToothIcon className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </td>
                </tr>
                {failureFor(row.companyId) && (
                  <tr>
                    <td colSpan={columnCount} className="px-2 pb-2">
                      <RowFailure>{failureFor(row.companyId)}</RowFailure>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {showConnect && (
        <ClientLinkDialog
          target={connectTarget ? { companyId: connectTarget.companyId, name: connectTarget.name } : null}
          onClose={() => setConnectTarget(null)}
          onSent={(companyId, asksKyc) => setSentLinks((prev) => ({ ...prev, [companyId]: { at: new Date().toISOString(), asksKyc } }))}
        />
      )}
      {showKyc && (
        <ClientKycDrawer
          target={kycTarget ? { companyId: kycTarget.companyId, name: kycTarget.name } : null}
          onOpenChange={(open) => {
            if (!open) setKycTarget(null)
          }}
          onSaved={(companyId, summary) => setSavedKyc((prev) => ({ ...prev, [companyId]: summary }))}
          awaiting={kycTarget !== null && kycReady(kycTarget.companyId)}
          linkSentAt={kycTarget ? kycLinkOut(kycTarget.companyId) : null}
          // One overlay at a time: the dialog takes the drawer's place.
          onSendLink={
            showConnect
              ? (companyId) => {
                  setKycTarget(null)
                  setConnectTarget(clients.find((c) => c.companyId === companyId) ?? null)
                }
              : undefined
          }
          next={nextReady ? { companyId: nextReady.companyId, name: nextReady.name } : null}
          onNext={(companyId) => setKycTarget(clients.find((c) => c.companyId === companyId) ?? null)}
        />
      )}

      <ConfirmDialog
        open={nudge !== null}
        onOpenChange={(open) => {
          if (!open) setNudge(null)
        }}
        title={nudge?.kind === 'one' ? t('bank_switch_nudge_title', { client: nudge.row.name }) : t('bank_switch_bulk_title', { count: nudge?.count ?? 0 })}
        description={nudge?.kind === 'one' ? t('bank_switch_nudge_description') : t('bank_switch_bulk_description')}
        confirmLabel={nudge?.kind === 'one' ? t('bank_switch_nudge_confirm') : t('bank_switch_bulk_confirm')}
        onConfirm={async () => (nudge ? sendNudge(nudge) : null)}
      />
    </div>
  )
}

interface AttestQueueCellProps {
  /** Null: the client has no attest step, shown as a dash. */
  value: AttestQueue | null
  disabled: boolean
  ariaLabel: string
  overdueLabel: (count: number) => string
  onOpen: () => void
}

/**
 * One attest queue of a client: the count, the nearest due date muted
 * beside it, and a chip when some have fallen due. A count opens the client
 * on the matching supplier invoice tab; zero is a muted 0, no attest step a
 * dash.
 */
function AttestQueueCell({ value, disabled, ariaLabel, overdueLabel, onOpen }: AttestQueueCellProps) {
  if (!value) return <span className="text-muted-foreground">-</span>
  if (value.count === 0) return <span className="text-muted-foreground tabular-nums">0</span>
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        onOpen()
      }}
      disabled={disabled}
      aria-label={ariaLabel}
      className="-mx-1 flex items-center gap-2 rounded-sm px-1 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <span className="tabular-nums text-foreground">{value.count}</span>
      {value.overdue > 0 && <Badge variant="warning">{overdueLabel(value.overdue)}</Badge>}
      {value.next_due && <span className="text-muted-foreground tabular-nums">{formatDate(value.next_due)}</span>}
    </button>
  )
}

interface ClientNumberCellProps {
  value: string | null
  canEdit: boolean
  editLabel: string
  /** Resolves true once saved; false keeps the field open (the caller toasts why). */
  onSave: (value: string | null) => Promise<boolean>
}

/**
 * The byrå's customer number: muted "-" when unset. For owners and admins
 * the value is a button that turns into a field in place; Enter or leaving
 * the field saves, Escape restores. An unchanged value saves nothing.
 */
function ClientNumberCell({ value, canEdit, editLabel, onSave }: ClientNumberCellProps) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  // Enter commits and closes the field; the blur that may follow must not commit again.
  const settled = useRef(false)

  const display = value ? (
    <span className="tabular-nums text-foreground">{value}</span>
  ) : (
    <span className="text-muted-foreground">-</span>
  )
  if (!canEdit) return display

  const open = () => {
    settled.current = false
    setDraft(value ?? '')
    setEditing(true)
  }

  const commit = async () => {
    if (settled.current) return
    const next = draft.trim()
    if (next === (value ?? '')) {
      settled.current = true
      setEditing(false)
      return
    }
    settled.current = true
    setSaving(true)
    const ok = await onSave(next || null)
    setSaving(false)
    if (ok) setEditing(false)
    else settled.current = false
  }

  if (!editing) {
    return (
      <button
        type="button"
        onClick={open}
        aria-label={editLabel}
        title={editLabel}
        className="-mx-1 rounded-sm px-1 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        {display}
      </button>
    )
  }

  return (
    <input
      autoFocus
      value={draft}
      maxLength={CLIENT_NUMBER_MAX_LENGTH}
      disabled={saving}
      aria-label={editLabel}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          void commit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          settled.current = true
          setEditing(false)
        }
      }}
      className={cn(FIELD_CLASS, '-my-1 h-7 w-24 px-2 tabular-nums')}
    />
  )
}

interface ClientTypeCellProps {
  /** Null when the type could not be read: a dash, and nothing to change. */
  annual: boolean | null
  canEdit: boolean
  clientName: string
  onSave: (annual: boolean) => Promise<void>
}

/**
 * Whether the client is ongoing (muted, the ordinary case) or a year-end
 * client. For owners and admins the word opens a menu with the two; choosing
 * the one it already is saves nothing.
 */
function ClientTypeCell({ annual, canEdit, clientName, onSave }: ClientTypeCellProps) {
  const t = useTranslations('clients')
  const [saving, setSaving] = useState(false)
  if (annual === null) return <span className="text-muted-foreground">-</span>
  const display = <span className={annual ? 'text-foreground' : 'text-muted-foreground'}>{annual ? t('type_annual') : t('type_ongoing_short')}</span>
  if (!canEdit) return display

  const choose = async (next: boolean) => {
    if (next === annual) return
    setSaving(true)
    await onSave(next)
    setSaving(false)
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={saving}
        aria-label={t('type_edit_aria', { client: clientName, type: annual ? t('type_annual') : t('type_ongoing') })}
        className="-mx-1 rounded-sm px-1 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-60"
      >
        {display}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={annual ? 'annual' : 'ongoing'} onValueChange={(value) => void choose(value === 'annual')}>
          <DropdownMenuRadioItem value="ongoing">{t('type_ongoing')}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="annual">{t('type_annual')}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface BankSwitchCellProps {
  value: ClientBankSwitch | null
  onNudge: () => void
  nudgeLabel: string
  day: (iso: string) => string
  labels: { done: string; fileImport: string; stopped: string; by: (date: string) => string }
}

/**
 * One client's campaign state. Normal states are muted text (done, file
 * import, no bank feed at all); the two that need the client to act carry a
 * chip and the nudge, which stops the row's click-through. The cell stays
 * narrow beside the list's other columns: the day short, the banks in the
 * title, the nudge an icon named by its label.
 */
function BankSwitchCell({ value, onNudge, nudgeLabel, day, labels }: BankSwitchCellProps) {
  if (!value) return <span className="text-muted-foreground">-</span>
  if (value.state === 'done') return <span className="text-muted-foreground">{labels.done}</span>
  const banks = value.banks.length > 0 ? value.banks.join(', ') : undefined
  if (value.state === 'uncovered') {
    return (
      <span className="whitespace-nowrap text-muted-foreground" title={banks}>
        {labels.fileImport}
      </span>
    )
  }
  return (
    <span className="flex items-center gap-1 whitespace-nowrap">
      <span title={banks}>
        {value.state === 'stopped' ? (
          <Badge variant="destructive">{labels.stopped}</Badge>
        ) : (
          <Badge variant="warning">{labels.by(day(value.deadline))}</Badge>
        )}
      </span>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="-my-1 text-muted-foreground hover:text-foreground"
        title={nudgeLabel}
        aria-label={nudgeLabel}
        onClick={(e) => {
          e.stopPropagation()
          onNudge()
        }}
      >
        <PaperAirplaneIcon className="h-4 w-4" aria-hidden="true" />
      </Button>
    </span>
  )
}

/** A cell with a link sent on this page: it reads as sent now, not opened, not finished. */
function withSentLink(cell: ClientConnectCell, sent: { at: string; asksKyc: boolean } | undefined): ClientConnectCell {
  if (!sent) return cell
  return { ...cell, link: { sentAt: sent.at, openedAt: null, finishedAt: null, expired: false, asksKyc: sent.asksKyc } }
}

interface ClientCardsProps {
  rows: ClientOverviewRow[]
  pendingId: string | null
  onEnter: (companyId: string) => void
  day: (iso: string) => string
  onClear: () => void
}

/**
 * The list on a phone, where the table would scroll sideways: one entry per
 * client, its name with what waits there (unbooked rows, the inbox) beside it
 * and its nearest deadline under it. A client with nothing waiting is its
 * name alone. The table's other columns stay on the wider window.
 */
function ClientCards({ rows, pendingId, onEnter, day, onClear }: ClientCardsProps) {
  const t = useTranslations('clients')
  const tCommon = useTranslations('common')
  return (
    <ul className="-mx-2 text-[13px] md:hidden">
      {rows.length === 0 && (
        <li className="flex flex-wrap items-center gap-x-3 border-b-hairline px-2 py-3 text-muted-foreground">
          <span>{t('no_matches')}</span>
          <Button variant="link" onClick={onClear}>
            {tCommon('clear_search')}
          </Button>
        </li>
      )}
      {rows.map((row) => {
        const waits = [
          row.unbookedCount > 0 ? t('phone_unbooked', { count: row.unbookedCount }) : null,
          row.inboxCount > 0 ? t('phone_inbox', { count: row.inboxCount }) : null,
        ].filter((text): text is string => text !== null)
        const deadline = row.nextDeadline
        return (
          <li key={row.companyId} className="border-b-hairline">
            <button
              type="button"
              disabled={pendingId !== null}
              onClick={() => onEnter(row.companyId)}
              className={cn(
                'flex w-full flex-col gap-1 rounded-md px-2 py-3 text-left transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70',
                pendingId && pendingId !== row.companyId && 'opacity-50',
              )}
            >
              <span className="flex w-full min-w-0 items-center gap-2">
                <span className="min-w-0 truncate font-medium text-foreground">{row.name}</span>
                {pendingId === row.companyId && <SpinnerIcon className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />}
                {waits.length > 0 && <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{waits.join(' · ')}</span>}
              </span>
              {deadline && (
                <span className="flex w-full min-w-0 items-center gap-2">
                  {deadline.urgency === 'overdue' && <Badge variant="destructive">{t('deadline_overdue')}</Badge>}
                  {deadline.urgency === 'action_needed' && <Badge variant="warning">{t('deadline_action_needed')}</Badge>}
                  <span className={cn('min-w-0 truncate', deadline.urgency === 'upcoming' && 'text-muted-foreground')}>{deadline.title}</span>
                  <span className="date-figures ml-auto shrink-0 text-muted-foreground">{day(deadline.dueDate)}</span>
                </span>
              )}
            </button>
          </li>
        )
      })}
    </ul>
  )
}
