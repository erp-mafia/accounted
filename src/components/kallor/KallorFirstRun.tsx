'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { BankTiles } from '@/components/bank-feed/BankTiles'
import { chosenBankOptions } from '@/components/bank-feed/use-bank-connect-flow'
import { useOpenPaymentsAvailability } from '@/components/bank-feed/use-open-payments-availability'
import { useOpenPaymentsConnections } from '@/components/bank-feed/use-open-payments-connections'
import { readsAutomatically, summarizeMailboxes, type MailConnectionsView } from '@/components/extensions/general/mail-connections'
import { useMailConnections } from '@/components/extensions/general/use-mail-connections'
import { IntakeAddressRow, type DoorRowFrameProps } from '@/components/inkorg/AddMailboxDialog'
import { DoorMark } from '@/components/inkorg/door-icon'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { useCompany } from '@/contexts/CompanyContext'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { POPULAR_BANKS } from '@/lib/cash-accounts/popular-banks'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { firstRunDue, firstRunMore, firstRunProgress } from '@/lib/kallor/sources'
import { persistUiState } from '@/lib/ui-state/client'
import { KallorSourcesProvider, useKallorSources } from './KallorSources'
import { KallorTileFor } from './source-tiles'
import { SOURCE_GRID_COMPACT_CLASS } from './SourceTile'
import { KALLOR_HREF, cameFromForPage, withCameFrom } from '@/lib/navigation/came-from'

/** Where the card's "Visa alla källor" leads: the gallery inside Att göra, where the card is. */

/**
 * The first visit in the Inkorg: a block over the list, never a dialog, that
 * asks for what sends the company money and underlag, in three steps: the
 * bank, the mail, and the rest. Shown while the company has no bank
 * connection or no mailbox, until this person closes it ("Klart för nu",
 * ui_state.kallor_intro_closed); lib/kallor/sources.ts firstRunDue decides.
 * The Inkorg renders it among its notices, so where the start step takes the
 * list's place it is not shown. Every press is the one its tile on Källor
 * makes.
 *
 * `closed`: this person closed it for this company, read by the page; then
 * nothing is read at all. Otherwise only the bank connections and the
 * mailboxes are read until they say the card is due: a company that has both
 * pays for nothing more.
 */
export function KallorFirstRun({ closed, compact = false }: { closed: boolean; compact?: boolean }) {
  const [gone, setGone] = useState(closed)
  if (gone) return null
  return <KallorFirstRunGate onClose={() => setGone(true)} compact={compact} />
}

function KallorFirstRunGate({ onClose, compact }: { onClose: () => void; compact: boolean }) {
  const { company, isSandbox, role } = useCompany()
  const openPayments = useOpenPaymentsAvailability()
  // Where this build connects no bank or no mailbox, that step asks nothing and counts as done.
  const banking = !isSandbox && (ENABLED_EXTENSION_IDS.has('enable-banking') || openPayments.status === 'available')
  const hasMail = ENABLED_EXTENSION_IDS.has('mail') && !isSandbox
  const bankRows = useOpenPaymentsConnections(banking ? (company?.id ?? null) : null).rows
  const mail = useMailConnections(hasMail)
  const hasBank = !banking ? true : bankRows === null ? null : bankRows.length > 0
  const hasMailbox = !hasMail ? true : mail.loading ? null : mail.view ? mail.view.connections.length > 0 : null
  if (!firstRunDue({ canWrite: role !== 'viewer', sandbox: isSandbox, closed: false, hasBank, hasMailbox })) return null
  return (
    <KallorFirstRunFrame compact={compact} hasBank={hasBank === true} hasMailbox={hasMailbox === true} onClose={onClose}>
    <KallorSourcesProvider scope="first-run">
      <KallorFirstRunCard
        onClose={onClose}
        hasBank={hasBank === true}
        hasMailbox={hasMailbox === true}
        connectedBank={bankRows?.[0]?.bank_name ?? null}
        connectedMailbox={mail.view?.connections[0]?.emailAddress ?? null}
        mailView={mail.view}
      />
    </KallorSourcesProvider>
    </KallorFirstRunFrame>
  )
}

/**
 * Where the Inkorg already holds work, the card is one line over it, not a
 * screen in front of it: the steps' progress and "Visa stegen", which opens
 * the card, and "Klart för nu". Where the Inkorg is empty the card is the
 * page, and shows whole from the start.
 */
function KallorFirstRunFrame({
  compact,
  hasBank,
  hasMailbox,
  onClose,
  children,
}: {
  compact: boolean
  hasBank: boolean
  hasMailbox: boolean
  onClose: () => void
  children: ReactNode
}) {
  const t = useTranslations('kallor')
  const { company } = useCompany()
  const [open, setOpen] = useState(!compact)
  if (open) return <>{children}</>
  const progress = firstRunProgress({ hasBank, hasMailbox })
  function close() {
    onClose()
    if (company?.id) persistUiState({ kallor_intro_closed: { [company.id]: new Date().toISOString() } })
  }
  return (
    <AttnLine
      tone="info"
      action={{ label: t('first_run_show'), onClick: () => setOpen(true) }}
      trailing={
        <span className="print:hidden">
          {' · '}
          <button type="button" onClick={close} className={QUIET_LINK_CLASS}>
            {t('first_run_close')}
          </button>
        </span>
      }
    >
      {t('first_run_line_compact', { done: progress.done, of: progress.of })}
    </AttnLine>
  )
}

function KallorFirstRunCard({
  onClose,
  hasBank,
  hasMailbox,
  connectedBank,
  connectedMailbox,
  mailView,
}: {
  onClose: () => void
  hasBank: boolean
  hasMailbox: boolean
  connectedBank: string | null
  connectedMailbox: string | null
  /** The mailboxes as the gate read them: whether Gmail may be connected, and whether it is then read automatically. */
  mailView: MailConnectionsView | null
}) {
  const t = useTranslations('kallor')
  const { company } = useCompany()
  const { groups, canWrite, gmail } = useKallorSources()

  const progress = firstRunProgress({ hasBank, hasMailbox })
  const more = firstRunMore(groups)
  const summary = summarizeMailboxes(mailView)

  function close() {
    onClose()
    if (company?.id) persistUiState({ kallor_intro_closed: { [company.id]: new Date().toISOString() } })
  }

  return (
    <section aria-labelledby="kallor-first-run-title" className="space-y-5 border-b-hairline pb-6 pt-2 animate-rise">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0 space-y-1">
          <h2 id="kallor-first-run-title" className="text-xl font-medium text-strong text-balance">
            {t('first_run_title')}
          </h2>
          <p className="text-[13px] text-muted-foreground">{t('first_run_line')}</p>
        </div>
        <p className="shrink-0 text-[13px] text-muted-foreground tabular-nums">{t('first_run_progress', { done: progress.done, of: progress.of })}</p>
      </div>

      <Step number={1} done={progress.bank} title={t('first_run_bank')} line={progress.bank ? bankDoneLine(t, connectedBank) : t('first_run_bank_line')} mark={progress.bank ? <BankWordmark name={connectedBank} /> : null}>
        {progress.bank ? null : <FirstRunBankTiles />}
      </Step>

      <Step
        number={2}
        done={progress.mail}
        title={t('first_run_mail')}
        line={progress.mail && connectedMailbox ? <span data-ph-mask="">{t('first_run_mail_done', { address: connectedMailbox })}</span> : t('first_run_mail_line')}
      >
        {progress.mail ? null : (
          <div className="grid gap-3 sm:grid-cols-2">
            {summary.canConnect ? (
              <button type="button" onClick={gmail.ask} disabled={!canWrite || gmail.connecting} className={CHOICE_CLASS}>
                <DoorMark door="mailbox" size={40} />
                <span className="min-w-0 space-y-0.5">
                  <span className="block text-[15px] font-medium text-strong">{t('first_run_gmail')}</span>
                  <span className="block text-xs text-muted-foreground">{readsAutomatically(mailView) ? t('first_run_gmail_line_auto') : t('first_run_gmail_line')}</span>
                </span>
              </button>
            ) : null}
            {ENABLED_EXTENSION_IDS.has('invoice-inbox') ? <IntakeAddressRow Row={ForwardAddressFrame} /> : null}
          </div>
        )}
      </Step>

      <Step number={3} done={false} title={t('first_run_more')} line={t('first_run_more_line')}>
        <div className="space-y-4">
          {more.length > 0 ? (
            <div className={SOURCE_GRID_COMPACT_CLASS}>
              {more.map((tile) => (
                <KallorTileFor key={tile.key} tile={tile} compact />
              ))}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Button asChild variant="link">
              <Link href={KALLOR_HREF}>{t('first_run_all')}</Link>
            </Button>
            <Button type="button" variant="ghost" onClick={close}>
              {t('first_run_close')}
            </Button>
          </div>
        </div>
      </Step>
    </section>
  )
}

/** A single object to choose (Koppla Gmail): the raised control, as Hem's bank tiles. */
const CHOICE_CLASS =
  'flex w-full cursor-pointer items-center gap-4 rounded-lg bg-control p-4 text-left shadow-raised transition-[box-shadow] duration-150 hover:shadow-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-40'

function bankDoneLine(t: ReturnType<typeof useTranslations>, bankName: string | null): ReactNode {
  return bankName ? <span data-ph-mask="">{t('first_run_bank_done_named', { bank: bankName })}</span> : t('first_run_bank_done')
}

/** One step: its number, or the check once it is done, its name and line, and what it offers under them. */
function Step({ number, done, title, line, mark, children }: { number: number; done: boolean; title: string; line: ReactNode; mark?: ReactNode; children?: ReactNode }) {
  return (
    <div className="space-y-3 border-t-hairline pt-4">
      <div className="flex items-center gap-3">
        {done ? (
          <StatusGlyph tone="ok" size={16} className="h-6 w-6" />
        ) : (
          <span aria-hidden="true" className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-secondary text-xs font-medium tabular-nums text-strong">
            {number}
          </span>
        )}
        <p className="min-w-0 flex-1 text-[13px]">
          <span className="font-medium text-strong">{title}</span> <span className="text-muted-foreground">· {line}</span>
        </p>
        {mark}
      </div>
      {children ? <div className="sm:pl-9">{children}</div> : null}
    </div>
  )
}

/** The connected bank's wordmark at the end of its done step, where the app has one (POPULAR_BANKS). */
function BankWordmark({ name }: { name: string | null }) {
  const icon = bankLogoUrl(name)
  const popular = icon ? POPULAR_BANKS.find((bank) => bank.logo === icon.replace('/logos/banks/', '/logos/banks/wordmarks/')) : undefined
  if (!popular) return null
  return (
    <span className="inline-flex h-7 shrink-0 items-center rounded-md dark:bg-white dark:px-2">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={popular.logo} alt="" style={{ height: Math.round(popular.height * 0.8) }} className="w-auto" />
    </span>
  )
}

/**
 * The banks companies here connect most, one tile each, and Annan bank: the
 * BankID dialog opens right here with the bank chosen where Open Payments
 * reads banks for the company (as Hem's Koppla banken), the bank page
 * otherwise.
 */
function FirstRunBankTiles() {
  const t = useTranslations('kallor')
  const pathname = usePathname()
  const { bank, canWrite } = useKallorSources()
  const inPlace = bank.openPayments.status === 'available' && canWrite
  return (
    <BankTiles
      label={t('first_run_bank_pick')}
      bankLabel={(choice) => t('first_run_bank_connect', { bank: choice.name })}
      otherLabel={t('first_run_bank_other')}
      onPick={inPlace ? (choice) => (choice ? bank.flow.open('new', chosenBankOptions(choice, bank.openPayments.banks)) : bank.flow.open('new')) : undefined}
      href={withCameFrom('/settings/banking', cameFromForPage(pathname))}
      className="max-w-[520px] grid-cols-2 sm:grid-cols-3"
    />
  )
}

/** The intake address as the mail step's second way: forward here. The row (copy, create, rename) is the Inkorg's own. */
function ForwardAddressFrame({ status, notes, children }: DoorRowFrameProps) {
  const t = useTranslations('kallor')
  return (
    <div className="space-y-2 rounded-lg bg-control p-4 shadow-raised">
      <p className="text-[13px] font-medium text-strong">{t('first_run_forward')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">{status}</div>
        {children}
      </div>
      {notes ? <div className="space-y-1 text-xs text-muted-foreground">{notes}</div> : null}
    </div>
  )
}
