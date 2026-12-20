'use client'

import { useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ClientLinkDialog } from '@/components/client-link/ClientLinkDialog'
import { Cog6ToothIcon, PaperAirplaneIcon, SpinnerIcon } from '@/components/icons'
import { useEnterClient } from '@/components/byra/use-enter-client'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { cn, formatDate } from '@/lib/utils'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { TOOLBAR_FIELD_CLASS } from '@/components/ui/field-classes'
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
import type { ClientsAccessView } from '@/lib/byra-billing/view'
import { awaitsAssessment, CLIENTS_KYC_PARAM, type KycSummary } from '@/lib/clients/kyc-fields'
import { AccessCell, AccessDialog } from './ClientAccess'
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
  /** Null while the campaign is off: no column, no nudges. */
  bankSwitchCampaign?: BankSwitchCampaignView | null
  /** The byrå's owners and admins edit the customer number in place; members only read it. */
  canEditClientNumber?: boolean
  /** Owners and admins have Nytt klientbolag in the header; the empty list points members elsewhere. */
  canCreate?: boolean
  /**
   * Who pays for each client's full access (lib/byra-billing): the Åtkomst
   * column and its choice. Null where byrå billing is off; the column also
   * stays away for a byrå on an open-ended agreement, which has nothing to
   * choose.
   */
  access?: ClientsAccessView | null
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
 * While the bank connection switch campaign is on, a Bankkoppling column
 * says where each client stands (a chip only where the client deviates:
 * byt senast, stoppad) and the byrå can ask one client, or every client that
 * has not switched, to connect the bank: a mail to the client's own owners
 * and admins (POST /api/clients/bank-switch/remind), since the switch is
 * signed with the client's BankID, not the byrå's.
 *
 * The first column is the byrå's own customer number for each client
 * (crm#1279): owners and admins click it to set, change or clear it in place
 * (PUT /api/clients/:companyId/client-number), so a byrå fills its whole
 * list without entering any client; the filter matches it too. The column
 * hides for a plain member while no client has a number.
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
 * Where the byrå chooses who pays for its clients (lib/byra-billing), an
 * Åtkomst column says each client's state, and the byrå's owners and admins
 * open the choice from it (ClientAccess.tsx).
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
export default function ClientsTable({ clients, bankSwitchCampaign = null, canEditClientNumber = false, canCreate = false, access = null, kyc = null, kycAnswered = NO_ANSWERS, kycOpen = null, attentionTaken = false, connect = null, initialSort = DEFAULT_CLIENT_SORT }: ClientsTableProps) {
  const t = useTranslations('clients')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [query, setQuery] = useState('')
  const { pendingId, enter } = useEnterClient()
  const [nudge, setNudge] = useState<NudgeTarget | null>(null)
  const [accessTarget, setAccessTarget] = useState<ClientOverviewRow | null>(null)
  const [kycTarget, setKycTarget] = useState<ClientOverviewRow | null>(null)
  const [connectTarget, setConnectTarget] = useState<ClientOverviewRow | null>(null)
  // A link sent on this page reads as sent at once, over the server-rendered cell.
  const [sentLinks, setSentLinks] = useState<Record<string, { at: string; asksKyc: boolean }>>({})
  // Records saved on this page, over the server-rendered ones.
  const [savedKyc, setSavedKyc] = useState<Record<string, KycSummary>>({})
  // Numbers saved on this page, over the server-rendered rows.
  const [savedNumbers, setSavedNumbers] = useState<Record<string, string | null>>({})
  const [sort, setSort] = useState<ClientSort>(initialSort)
  // One save at a time, in choice order (lib/ui-state/ordered-save.ts): two
  // in flight could land in either order and leave the older choice stored.
  const [saveSort] = useState(() => createOrderedSave<ClientSort>((client_sort) => saveUiState({ client_sort })))

  const withNumbers = useMemo(
    () => clients.map((c) => (c.companyId in savedNumbers ? { ...c, clientNumber: savedNumbers[c.companyId] } : c)),
    [clients, savedNumbers],
  )
  const rows = useMemo(() => sortClientRowsBy(filterClientRows(withNumbers, query), sort), [withNumbers, query, sort])
  const showClientNumber = canEditClientNumber || withNumbers.some((c) => c.clientNumber)
  const showBankSwitch = bankSwitchCampaign !== null
  const showAttest = withNumbers.some((c) => c.attest)
  const showAccess = access !== null && access.licence.kind !== 'agreement'
  const showKyc = kyc !== null
  const showConnect = connect !== null
  const columnCount = 6 + (showClientNumber ? 1 : 0) + (showBankSwitch ? 1 : 0) + (showAttest ? 2 : 0) + (showAccess ? 1 : 0) + (showKyc ? 1 : 0) + (showConnect ? 1 : 0)
  const notSwitched = useMemo(
    () => clients.filter((c) => c.bankSwitch?.state === 'pending' || c.bankSwitch?.state === 'stopped'),
    [clients],
  )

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
  const readyClients = showKyc ? sortClientRowsBy(withNumbers, sort).filter((c) => kycReady(c.companyId)) : []
  const nextReady = readyClients.find((c) => c.companyId !== kycTarget?.companyId)

  const chooseSort = (value: string) => {
    const next = readClientSort(value)
    setSort(next)
    // A refused save is not put back: the order is cosmetic, and the next
    // choice stores it again.
    void saveSort(next, () => {})
  }

  async function sendNudge(target: NudgeTarget) {
    const res = await fetch('/api/clients/bank-switch/remind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target.kind === 'one' ? { company_id: target.row.companyId } : { all: true }),
    })
    const body = (await res.json().catch(() => ({}))) as { data?: { sent?: number; recently_sent?: number; recipients?: number }; error?: unknown }
    if (!res.ok || body.error) {
      toast({ title: t('bank_switch_nudge_failed'), description: getErrorMessage(body, { locale, statusCode: res.status }), variant: 'destructive' })
      throw new Error('nudge failed')
    }
    if (target.kind === 'one') {
      toast({ title: t('bank_switch_nudge_sent', { client: target.row.name }) })
    } else {
      toast({ title: t('bank_switch_bulk_sent', { sent: body.data?.sent ?? 0, recent: body.data?.recently_sent ?? 0 }) })
    }
  }

  async function saveClientNumber(row: ClientOverviewRow, value: string | null): Promise<boolean> {
    try {
      const res = await fetch(`/api/clients/${row.companyId}/client-number`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_number: value }),
      })
      const body = (await res.json().catch(() => ({}))) as { data?: { client_number: string | null }; error?: unknown }
      if (!res.ok || body.error) {
        toast({ title: t('client_number_save_failed'), description: getErrorMessage(body, { locale, statusCode: res.status }), variant: 'destructive' })
        return false
      }
      setSavedNumbers((prev) => ({ ...prev, [row.companyId]: body.data?.client_number ?? null }))
      return true
    } catch (error) {
      toast({ title: t('client_number_save_failed'), description: getErrorMessage(error, { locale }), variant: 'destructive' })
      return false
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
        {showBankSwitch && notSwitched.length > 0 && (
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
            {(showClientNumber || sort === 'client_number') && (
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

      <div className="-mx-2 overflow-x-auto">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              {showClientNumber && <th className={cn(TH_CLASS, 'hidden md:table-cell')}>{t('col_client_number')}</th>}
              <th className={TH_CLASS}>{t('col_company')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('col_unbooked')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('col_inbox')}</th>
              {showAttest && <th className={TH_CLASS}>{t('col_attest_waiting')}</th>}
              {showAttest && <th className={TH_CLASS}>{t('col_attest_ready')}</th>}
              <th className={TH_CLASS}>{t('col_next_deadline')}</th>
              <th className={cn(TH_CLASS, LAST_BOOKED_CLASS)}>{t('col_last_booked')}</th>
              {showConnect && <th className={TH_CLASS}>{t('col_connect')}</th>}
              {showKyc && <th className={TH_CLASS}>{t('col_kyc')}</th>}
              {showAccess && <th className={TH_CLASS}>{t('col_access')}</th>}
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
              <tr
                key={row.companyId}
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
                    onClick={canEditClientNumber ? (e) => e.stopPropagation() : undefined}
                  >
                    <ClientNumberCell
                      value={row.clientNumber}
                      canEdit={canEditClientNumber}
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
                    <span className="flex items-center gap-2" title={formatDate(row.nextDeadline.dueDate)}>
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
                        )}
                      >
                        {row.nextDeadline.title}
                      </span>
                      {/* The chip says how it stands; the day itself where there is room. */}
                      <span className="hidden whitespace-nowrap text-muted-foreground tabular-nums min-[1440px]:inline">
                        {formatDate(row.nextDeadline.dueDate)}
                      </span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">-</span>
                  )}
                </td>
                <td className={cn(TD_CLASS, 'date-figures', LAST_BOOKED_CLASS)}>
                  {row.lastBookedDate ? (
                    <span className="text-muted-foreground">
                      {formatDate(row.lastBookedDate)}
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
                {showAccess && access && (
                  <td className={TD_CLASS}>
                    {access.companies[row.companyId] ? (
                      <AccessCell
                        state={access.companies[row.companyId]!.state}
                        canManage={access.canManage}
                        disabled={pendingId !== null}
                        clientName={row.name}
                        onChoose={() => setAccessTarget(row)}
                      />
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </td>
                )}
                {showBankSwitch && (
                  <td className={TD_CLASS}>
                    <BankSwitchCell
                      value={row.bankSwitch ?? null}
                      onNudge={() => setNudge({ kind: 'one', row })}
                      nudgeLabel={t('bank_switch_nudge')}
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
      {showAccess && access && (
        <AccessDialog
          access={access}
          target={
            accessTarget && access.companies[accessTarget.companyId]
              ? {
                  companyId: accessTarget.companyId,
                  name: accessTarget.name,
                  state: access.companies[accessTarget.companyId]!.state,
                  clientContacts: access.companies[accessTarget.companyId]!.clientContacts,
                }
              : null
          }
          onOpenChange={(open) => {
            if (!open) setAccessTarget(null)
          }}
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
        onConfirm={async () => {
          if (nudge) await sendNudge(nudge)
        }}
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
      className="-my-1 h-7 w-24 rounded-lg px-2 text-[13px] tabular-nums transition-colors duration-150 focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/20 disabled:opacity-50 bg-control shadow-raised"
    />
  )
}

interface BankSwitchCellProps {
  value: ClientBankSwitch | null
  onNudge: () => void
  nudgeLabel: string
  labels: { done: string; fileImport: string; stopped: string; by: (date: string) => string }
}

/**
 * One client's campaign state. Normal states are muted text (done, file
 * import, no bank feed at all); the two that need the client to act carry a
 * chip and the nudge button, which stops the row's click-through.
 */
function BankSwitchCell({ value, onNudge, nudgeLabel, labels }: BankSwitchCellProps) {
  if (!value) return <span className="text-muted-foreground">-</span>
  if (value.state === 'done') return <span className="text-muted-foreground">{labels.done}</span>
  if (value.state === 'uncovered') {
    return (
      <span className="text-muted-foreground">
        {labels.fileImport}
        {value.banks.length > 0 && <span> · {value.banks.join(', ')}</span>}
      </span>
    )
  }
  return (
    <span className="flex items-center gap-2">
      {value.state === 'stopped' ? (
        <Badge variant="destructive">{labels.stopped}</Badge>
      ) : (
        <Badge variant="warning">{labels.by(formatDate(value.deadline))}</Badge>
      )}
      {value.banks.length > 0 && <span className="truncate text-muted-foreground">{value.banks.join(', ')}</span>}
      <Button
        variant="ghost"
        className="ml-auto text-muted-foreground hover:text-foreground"
        onClick={(e) => {
          e.stopPropagation()
          onNudge()
        }}
      >
        {nudgeLabel}
      </Button>
    </span>
  )
}

/** A cell with a link sent on this page: it reads as sent now, not opened, not finished. */
function withSentLink(cell: ClientConnectCell, sent: { at: string; asksKyc: boolean } | undefined): ClientConnectCell {
  if (!sent) return cell
  return { ...cell, link: { sentAt: sent.at, openedAt: null, finishedAt: null, expired: false, asksKyc: sent.asksKyc } }
}
