'use client'

import { useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { BankStateLine } from '@/components/bank-feed/BankStateLine'
import { BankTiles } from '@/components/bank-feed/BankTiles'
import { chosenBankOptions, useBankConnectFlow } from '@/components/bank-feed/use-bank-connect-flow'
import { useOpenPaymentsAvailability } from '@/components/bank-feed/use-open-payments-availability'
import { Button } from '@/components/ui/button'
import { DrawnCheck } from '@/components/ui/done-chip'
import { useBookingScreenEnabled } from '@/contexts/CompanyContext'
import { unfinishedBank, unfinishedBankHref, type CompanyBankState } from '@/lib/bank-sync/company-bank-state'
import { toBookDoor } from '@/lib/bookkeeping/to-book'
import { AI_CLIENTS, pickConnectedAiClient, type AiClient, type AiConnection } from '@/lib/onboarding/ai-clients'
import type { FirstThing } from '@/lib/onboarding/first-thing'
import type { FirstThingFacts } from '@/lib/onboarding/first-thing-facts'
import { MIGRATION_PROVIDERS } from '@/lib/providers/catalog'
import type { MoveReceipt } from '@/lib/providers/move-receipt'
import { saveUiState } from '@/lib/ui-state/client'
import { AI_TASK_LABEL_KEY, aiTaskHref } from '@/lib/worklist/ai-task'
import type { FirstRunClient } from './HemFirstRun'
import { HemMoveReceipt } from './HemMoveReceipt'
import { KvittojaktenButton } from './KvittojaktenButton'
import { useRefreshWhile } from './use-refresh-while'

// Rendered on the server like the rest; the browser loads it only where one of them is the first thing.
const HemFirstRun = dynamic(() => import('./HemFirstRun').then((mod) => mod.HemFirstRun))
const HemCaughtUp = dynamic(() => import('./HemFirstRun').then((mod) => mod.HemCaughtUp))

interface HemFirstThingProps {
  /** What comes first, what is in and what comes after (lib/onboarding/first-thing.ts). */
  firstThing: FirstThing
  facts: FirstThingFacts
  /** The AI clients whose connection belongs to this company (a hand-off prompt names no company). */
  clients: AiClient[]
  /** The person's agents, whichever company each connection belongs to. */
  aiConnection: AiConnection
  /** The receipt of the company's move here, folded under the block; null when there is none to show. */
  moveReceipt: MoveReceipt | null
  /** Where "connect the bank" leads where the bank dialog does not open in place (the checklist's bank step). */
  bankHref: string
  /** Where a bank statement file is imported. */
  bankFileHref: string
  /** How far the company has come with connecting its bank (lib/bank-sync/company-bank-state). */
  bankState: CompanyBankState
  /** The company's inbox page (WorklistCounts.inboxHref). */
  inboxHref: string | null
  companyId: string
  /** The prepared operations that wait for a yes (the worklist's pending_operations count). */
  proposals: number
  /**
   * An answer to a question was given a moment ago and is being gone through:
   * the block says so and reads the page again by itself, so what the answer
   * leads to (a prepared booking, a follow-up question) shows without a reload.
   */
  readingAnswers: boolean
}

/**
 * Hem for a new company: what is already in, one named first thing, what
 * comes after it, and one quiet button that brings the usual Hem back. The
 * bank rows, and the end of a day they were booked on, are HemFirstRun's. It
 * shows the counts and lists Hem already reads and decides nothing about the
 * books. The one primary button of the page is in here; the top bar carries
 * none. Laid out as the app's state block (components/ui/empty-state):
 * centered where the first row would be, everything on one axis.
 */
export function HemFirstThing({
  firstThing: { kind, lead, after, last },
  facts,
  clients,
  aiConnection,
  moveReceipt,
  bankHref,
  bankFileHref,
  bankState,
  inboxHref,
  companyId,
  proposals,
  readingAnswers,
}: HemFirstThingProps) {
  const t = useTranslations('dashboard')
  const tBankState = useTranslations('bank_state')
  const router = useRouter()
  const bookingScreen = useBookingScreenEnabled()
  const [closing, setClosing] = useState(false)
  const [failed, setFailed] = useState(false)
  // Folded, unless the move left something for the person to do.
  const [moveOpen, setMoveOpen] = useState(Boolean(moveReceipt?.left))
  useRefreshWhile(readingAnswers)

  const bookHref = toBookDoor(bookingScreen, aiTaskHref('book_transaction', inboxHref))

  async function showAll() {
    setClosing(true)
    setFailed(false)
    try {
      const res = await saveUiState({ first_thing_closed: { [companyId]: new Date().toISOString() } })
      if (!res.ok) throw new Error('save failed')
      router.refresh()
    } catch {
      setFailed(true)
      setClosing(false)
    }
  }

  const link = (href: string, label: string, variant: 'default' | 'link') => (
    <Button asChild variant={variant} size={variant === 'default' ? 'toolbar' : undefined}>
      <Link href={href}>{label}</Link>
    </Button>
  )

  // What is in already, and only that: the books, the bank, each connected AI.
  const inMarks: { key: string; label: string }[] = []
  if (lead === 'books' || lead === 'books_and_bank') inMarks.push({ key: 'books', label: t('first_thing_in_books') })
  if (lead === 'bank' || lead === 'books_and_bank') inMarks.push({ key: 'bank', label: t('first_thing_in_bank') })
  for (const id of clients) {
    const name = AI_CLIENTS.find((c) => c.id === id)?.name
    if (name) inMarks.push({ key: `ai-${id}`, label: name })
  }

  // Before one whose connection belongs to this company, any of the person's: that one gets the request copied.
  const clientId = pickConnectedAiClient(clients) ?? pickConnectedAiClient(aiConnection.clients)
  const info = AI_CLIENTS.find((c) => c.id === clientId)
  // Connected, but no chat can be opened in it (Claude Code, Cursor): it gets the request to paste.
  const client: FirstRunClient | null = aiConnection.connected ? { info: info ?? null, bound: info !== undefined && clients.includes(info.id) } : null

  let title = ''
  let why: ReactNode = null
  let primary: ReactNode = null
  let second: ReactNode = null
  let run: ReactNode = null

  if (kind === 'approve_proposals') {
    title = t('first_thing_approve_title')
    why = t('first_thing_approve_why', { count: proposals })
    primary = link('/pending', t('first_thing_approve_action'), 'default')
  } else if (kind === 'connect_bank') {
    title = t('first_thing_connect_title')
    const unfinished = unfinishedBank(bankState)
    why = unfinished ? <BankStateLine state={unfinished} /> : t('first_thing_connect_why')
    // A connection that only waits for something goes on where it is; the banks are for a new try.
    const goesOn = unfinished?.kind === 'choose_accounts' || unfinished?.kind === 'signing' || unfinished?.kind === 'attention'
    primary = goesOn ? (
      link(unfinishedBankHref(unfinished, bankHref), tBankState(`action_${unfinished.kind}`), 'default')
    ) : (
      <ConnectBankTiles href={bankHref} />
    )
    // The line of a refused or abandoned attempt offers the file itself.
    if (!unfinished || goesOn) second = link(bankFileHref, t('first_thing_connect_file'), 'link')
  } else if (kind === 'import_bank_file') {
    title = t('first_thing_import_title')
    why = t('first_thing_import_why')
    primary = link(bankFileHref, t('first_thing_import_action'), 'default')
  } else if (kind === 'book_bank_rows') {
    run = (
      <HemFirstRun
        client={client}
        facts={facts}
        last={last}
        books={lead === 'books' || lead === 'books_and_bank'}
        moveReceipt={moveReceipt}
        bookHref={bookHref}
      />
    )
  } else if (kind === 'caught_up') {
    run = (
      <HemCaughtUp
        client={client}
        facts={facts}
        later={after.map((task) => ({ ...task, href: aiTaskHref(task.category, inboxHref) }))}
      />
    )
  } else if (kind === 'find_receipts') {
    title = t('first_thing_receipts_title')
    why = t('first_thing_receipts_why')
    primary =
      clients.length > 0 ? (
        <KvittojaktenButton clients={clients} />
      ) : (
        link(aiTaskHref('verifikat_missing_document', inboxHref), t('first_thing_receipts_action'), 'default')
      )
  } else {
    title = t('first_thing_documents_title')
    why = t('first_thing_documents_why')
    primary = link(aiTaskHref('inbox_document', inboxHref), t('first_thing_documents_action'), 'default')
  }

  const movedFrom = moveReceipt?.sources.length === 1 ? MIGRATION_PROVIDERS.find((p) => p.id === moveReceipt.sources[0].id)?.name : undefined

  const block = (
    <section
      className="mx-auto flex max-w-[560px] flex-col items-center pb-2 pt-10 text-center animate-rise"
      aria-labelledby="hem-first-thing-title"
    >
      {!run && inMarks.length > 0 && (
        <ul className="mb-5 flex flex-wrap items-center justify-center gap-x-5 gap-y-2" aria-label={t('first_thing_in_label')}>
          {inMarks.map((mark, index) => (
            <li key={mark.key} className="inline-flex items-center gap-1.5 text-[13px] text-foreground">
              {/* Each check draws a moment after the one before it. */}
              <DrawnCheck delayMs={150 + index * 120} />
              {mark.label}
            </li>
          ))}
        </ul>
      )}

      {/* Said only until what the answers lead to is on the page: the prepared bookings then say it themselves. */}
      {readingAnswers && kind !== 'approve_proposals' && (
        <p className="mb-5 text-[13px] text-muted-foreground text-balance" aria-live="polite">
          {t('first_thing_reading_answers')}
        </p>
      )}

      {run ?? (
        <>
          <h2 id="hem-first-thing-title" className="text-xl font-medium text-strong text-balance">
            {title}
          </h2>
          <p className="mt-1 text-[13px] text-muted-foreground text-balance">{why}</p>

          <div className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
            {primary}
            {second}
          </div>
        </>
      )}

      {/* Not where only what can wait is left: the title then says that this is the last of it. */}
      {after.length > 0 && !(run && last) && (
        <div className="mt-10 w-full max-w-sm space-y-1 text-left">
          <h3 className="text-[12px] font-medium text-muted-foreground">{t('first_thing_after_title')}</h3>
          <ol className="border-t-hairline">
            {after.map((task, index) => (
              <li key={task.category} className="border-b-hairline">
                <Link
                  href={
                    task.category === 'book_transaction'
                      ? bookHref
                      : aiTaskHref(task.category, inboxHref)
                  }
                  className="flex min-h-11 items-center gap-3 text-[13px] hover:bg-secondary/35"
                >
                  {/* The first thing is number one: the list goes on from two. */}
                  <span className="w-4 text-muted-foreground tabular-nums">{index + 2}</span>
                  <span className="min-w-0 flex-1 truncate text-foreground">{t(AI_TASK_LABEL_KEY[task.category])}</span>
                  <span className="tabular-nums text-muted-foreground">{task.count}</span>
                </Link>
              </li>
            ))}
          </ol>
        </div>
      )}

      <div className="mt-6 space-y-1">
        <div className="flex flex-wrap items-center justify-center gap-x-1">
          {moveReceipt && (
            <Button type="button" variant="ghost" aria-expanded={moveOpen} onClick={() => setMoveOpen((open) => !open)}>
              {movedFrom
                ? t(moveOpen ? 'first_thing_move_hide' : 'first_thing_move_show', { source: movedFrom })
                : t(moveOpen ? 'first_thing_move_hide_any' : 'first_thing_move_show_any')}
            </Button>
          )}
          <Button type="button" variant="ghost" onClick={showAll} loading={closing}>
            {t('first_thing_show_all')}
          </Button>
        </div>
        {failed && (
          <p className="text-[13px] text-destructive" role="alert">
            {t('first_thing_close_failed')}
          </p>
        )}
      </div>
    </section>
  )

  return (
    <>
      {block}
      {moveReceipt && moveOpen && <HemMoveReceipt receipt={moveReceipt} companyId={companyId} />}
    </>
  )
}

/** The bank dialog, loaded when it is first opened. */
const BankConnectDialog = dynamic(() => import('@/components/bank-feed/BankConnectDialog').then((mod) => mod.BankConnectDialog), { ssr: false })

/**
 * "Koppla banken" as the banks companies here connect most, one tile each
 * (POPULAR_BANKS), and "Annan bank" for the rest. Where the company's bank is
 * connected through the BankID dialog, a tile opens that dialog right here
 * with its bank already chosen, at its BankID when nothing else is left to
 * choose (chosenBankOptions; Annan bank opens it at the list), and once it
 * closes the page reads the company again (the first thing is then the next
 * one, or the block says where the connection stopped). Elsewhere, and until
 * that is known, each tile is the link to where a bank is connected. A bank
 * that signs on its own page comes back to the bank settings, which take the
 * dialog up again.
 */
function ConnectBankTiles({ href }: { href: string }) {
  const t = useTranslations('dashboard')
  const router = useRouter()
  const openPayments = useOpenPaymentsAvailability()
  const bankFlow = useBankConnectFlow('banking')
  const inPlace = openPayments.status === 'available'

  return (
    <>
      <BankTiles
        label={t('first_thing_connect_action')}
        bankLabel={(bank) => t('first_thing_connect_bank', { bank: bank.name })}
        otherLabel={t('first_thing_connect_other')}
        onPick={inPlace ? (bank) => (bank ? bankFlow.open('new', chosenBankOptions(bank, openPayments.banks)) : bankFlow.open('new')) : undefined}
        href={href}
        className="mb-2 max-w-[520px] grid-cols-2 sm:grid-cols-3"
      />
      {bankFlow.isOpen ? (
        // The dialog shows its own last step first: the page is read again when it has closed.
        <BankConnectDialog flow={bankFlow} onClosed={() => router.refresh()} />
      ) : null}
    </>
  )
}
