'use client'

import { useEffect, useRef, useState, useSyncExternalStore, useTransition, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { AdjustmentsHorizontalIcon, ChevronDownIcon, InboxIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useRowFailure } from '@/components/ui/row-failure'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { hemBlockRows, shownHemBlocks, type HemBlockChoice, type HemBlockId } from '@/lib/hem/blocks'
import { storedHemPages, withHemPageChange, type HemPage, type HemPageChange } from '@/lib/hem/pages'
import { useClockValue } from '@/lib/hooks/use-clock-value'
import { capitalize } from '@/lib/byra/tasks/format'
import { saveUiState } from '@/lib/ui-state/client'
import { createOrderedSave, type RefusedSave } from '@/lib/ui-state/ordered-save'
import { cn } from '@/lib/utils'
import { DECISION_INBOX_PATH } from '@/lib/worklist/decision-inbox-address'
import type { HemStep } from '@/lib/worklist/hem-step'
import type { UserUiState } from '@/types'
import { leadElement, ListRow, NeedGroups, PhoneStartButton, stepLead, TopBarAction, weekdayLine, type LeadAction, type NeedRow } from './att-gora-views'
import { HemBlockSkeleton } from './HemBlockParts'
import { HemNextStep, useRefreshOnReturn, useWeeklyRun } from './HemNextStep'
import { HemPages } from './HemPages'
import { HemPrimaryTaken, useInboxCount } from './need-count'
import { countThings, countUrgentThings, overviewRows } from './need-model'

/** Loaded when they are opened, not with Hem. */
const HemCustomize = dynamic(() => import('./HemCustomize').then((m) => m.HemCustomize), { ssr: false })
const HemPageDialog = dynamic(() => import('./HemPageDialog').then((m) => m.HemPageDialog), { ssr: false })

/** Which of the blocks connect what fills them (HemConnect), when they are shown. */
export type HemConnects = Record<'bank' | 'tax_account', boolean>

/** What the server read for Hem as an overview (app/(dashboard)/hem-sections.tsx). */
export interface HemOverviewData {
  choice: HemBlockChoice
  pages: HemPage[]
  /** The person's own choices could not be read: the default is shown, and nothing is stored over them. */
  unread: boolean
  /** The person's Claude: connected and starting in this company, connected but starting in another, or not connected. */
  claude: 'here' | 'elsewhere' | 'none'
  /** The blocks shown when the page was read, each streaming by itself. */
  blocks: Partial<Record<HemBlockId, ReactNode>>
  /** The blocks with nothing to show while Kom igång is open (lib/hem/blocks waitingHemBlocks): left out until there is. */
  waiting: HemBlockId[]
  connects: HemConnects
  /** There are drafts to go on with (the Fortsätt pane has rows). */
  hasDrafts: boolean
}

/** Says in place why a change was not stored. */
function useSaveFailure() {
  const t = useTranslations('hem_overview')
  const locale = useLocale() as ErrorLocale
  const { failureFor, fail, clear } = useRowFailure()
  function say(body: unknown, status?: number) {
    fail('save', `${t('save_failed')}. ${getErrorMessage(body, { statusCode: status, locale })}`)
  }
  return { failure: failureFor('save'), say, clear }
}

/** What the server holds: as the page was read, until a save says more or the page is read again. */
function useHeld<T>(read: T) {
  const [held, setHeld] = useState(read)
  const [seen, setSeen] = useState(read)
  if (seen !== read) {
    setSeen(read)
    setHeld(read)
  }
  return [held, setHeld] as const
}

/**
 * The person's blocks. A press shows at once and is stored after: the last
 * one wins, and a refused one goes back to what the server holds. A block
 * switched on is read by reading the page again, once the choice is stored.
 */
function useBlockChoice(data: HemOverviewData, companyId: string) {
  const router = useRouter()
  const { failure, say, clear } = useSaveFailure()
  const [held, setHeld] = useHeld(data.choice)
  const [asked, setAsked] = useState<HemBlockChoice | null>(null)
  const [save] = useState(() => createOrderedSave<HemBlockChoice>((next) => saveUiState({ hem_blocks: { [companyId]: next } })))
  const [reading, startReading] = useTransition()
  const newest = useRef<HemBlockChoice | null>(null)
  // The page as it is once a save has been answered, not as it was at the press.
  const page = useRef({ blocks: data.blocks, waiting: data.waiting, reading })
  useEffect(() => {
    page.current = { blocks: data.blocks, waiting: data.waiting, reading }
  }, [data.blocks, data.waiting, reading])

  async function store(next: HemBlockChoice) {
    newest.current = next
    clear()
    setAsked(next)
    const refusals: RefusedSave<HemBlockChoice>[] = []
    await save(next, (refusal) => {
      refusals.push(refusal)
    })
    // A newer press is on its way: it answers for this one too.
    if (newest.current !== next) return
    setAsked(null)
    const [refused] = refusals
    if (refused) {
      if (refused.lastSaved) setHeld(refused.lastSaved)
      // A refusal without a readable body still has its status to go by.
      const body: unknown = refused.response ? await refused.response.json().catch(() => null) : refused.error
      say(body, refused.response?.status)
      return
    }
    setHeld(next)
    // Also when a reading is under way: it may have begun before this was stored.
    if (page.current.reading || shownHemBlocks(next).some((id) => page.current.blocks[id] === undefined && !page.current.waiting.includes(id))) {
      startReading(() => router.refresh())
    }
  }
  return { choice: asked ?? held, store, failure }
}

/**
 * The person's pages. A change shows at once; the save sends the change, not
 * the list, and the server answers with the list as it now is, pages added in
 * another tab included.
 */
function usePages(read: HemPage[], companyId: string) {
  const { failure, say, clear } = useSaveFailure()
  const [held, setHeld] = useHeld(read)
  const [unanswered, setUnanswered] = useState<HemPageChange[]>([])

  async function change(next: HemPageChange) {
    clear()
    setUnanswered((changes) => [...changes, next])
    try {
      const response = await saveUiState({ hem_pages: { [companyId]: next } })
      // An answer without a readable body still has its status to go by.
      const body = (await response.json().catch(() => null)) as { data?: { ui_state?: UserUiState } } | null
      if (!response.ok) say(body, response.status)
      else if (body?.data?.ui_state) setHeld(storedHemPages(body.data.ui_state, companyId))
      else setHeld((pages) => withHemPageChange(pages, next))
    } catch (err) {
      say(err)
    }
    setUnanswered((changes) => changes.filter((other) => other !== next))
  }
  return { pages: unanswered.reduce<HemPage[]>(withHemPageChange, held), change, failure }
}

const subscribeToHash = (onChange: () => void) => {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}

/**
 * What the Inkorg does not hold, folded: Hem names it and stops there. A link
 * to one of its groups (/#review) opens it.
 */
function OtherRows({ rows, todayIso, resume }: { rows: NeedRow[]; todayIso: string; resume: ReactNode }) {
  const t = useTranslations('hem_overview')
  const tHem = useTranslations('hem')
  const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash.slice(1), () => '')
  const linked = rows.some((row) => row.group === hash)
  // A press holds until the address leads somewhere else.
  const [pressed, setPressed] = useState<boolean | null>(null)
  const [seenHash, setSeenHash] = useState(hash)
  if (seenHash !== hash) {
    setSeenHash(hash)
    setPressed(null)
  }
  const open = pressed ?? linked
  useEffect(() => {
    if (linked && open) document.getElementById(hash)?.scrollIntoView({ block: 'start' })
  }, [linked, open, hash])
  return (
    <section>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setPressed(!open)}
        className="-mx-2 flex min-h-9 items-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground transition-colors duration-150 hover:text-strong pointer-coarse:min-h-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
      >
        {t('other')}
        <ChevronDownIcon className={cn('h-3.5 w-3.5 transition-transform duration-150', open && 'rotate-180')} aria-hidden />
      </button>
      {open && (
        <div className="space-y-8">
          {rows.length > 0 && <NeedGroups rows={rows} todayIso={todayIso} t={tHem} />}
          {resume}
        </div>
      )}
    </section>
  )
}

/**
 * Hem as an overview: the day, whether anything is urgent, one row to the
 * Inkorg, and the blocks the person chose. The to-do list Hem otherwise is
 * lives in the Inkorg; what the Inkorg does not hold is one press away, so
 * nothing that waits is without a place here.
 */
export function HemOverview({
  data,
  rows,
  step,
  approveHref = DECISION_INBOX_PATH,
  todayIso,
  notStarted,
  lead,
  clearBody,
  incomplete,
  afterHeadline,
  resume,
  connections,
}: {
  data: HemOverviewData
  rows: NeedRow[]
  step: HemStep | null
  approveHref?: string
  todayIso: string
  /** The rest is what HemCalm takes, with the same meaning (att-gora-views.tsx). */
  notStarted: boolean
  lead: LeadAction | null
  clearBody: ReactNode
  incomplete: boolean
  afterHeadline?: ReactNode
  resume?: ReactNode
  /** The connections still to make, without the ones a block here makes. */
  connections: (inBlocks: HemConnects) => ReactNode
}) {
  const t = useTranslations('hem_overview')
  const tHem = useTranslations('hem')
  const tCommon = useTranslations('common')
  const locale = useLocale()
  const router = useRouter()
  const company = useCompanyOptional()?.company
  const companyId = company?.id ?? ''
  const dateLine = useClockValue((now, timeZone) => weekdayLine(now, timeZone, locale))
  const inboxCount = useInboxCount(company?.id)
  const handedOff = useRefreshOnReturn()
  const weekly = useWeeklyRun(handedOff)
  const [customizing, setCustomizing] = useState(false)
  const [building, setBuilding] = useState<'pick' | 'link' | null>(null)

  const { choice, store: storeChoice, failure: choiceFailure } = useBlockChoice(data, companyId)
  const { pages, change: changePages, failure: pagesFailure } = usePages(data.pages, companyId)

  const { urgent, other } = overviewRows(rows, todayIso)
  // A link to a group (/#review) leads to its first urgent row when none of it is under Övrigt.
  const anchorOf = ({ group }: NeedRow, index: number) =>
    urgent.findIndex((row) => row.group === group) === index && !other.some((row) => row.group === group) ? group : undefined
  const urgentThings = countUrgentThings(rows, todayIso)
  // Nothing booked and nothing waiting: the page leads with getting started.
  const starting = notStarted && rows.length === 0
  const chosen = shownHemBlocks(choice)
  const shown = chosen.filter((id) => !data.waiting.includes(id))
  const inBlocks: HemConnects = {
    bank: data.connects.bank && shown.includes('bank'),
    tax_account: data.connects.tax_account && shown.includes('tax_account'),
  }
  // The bank block is the way to a first row then: one ask, never three on a page.
  const primary = stepLead(step, tHem, approveHref, tHem('step_prepare_prompt'), handedOff) ?? (starting && !inBlocks.bank ? lead : null)
  const customize = (className?: string) => !data.unread && (
    <Button variant="outline" size="toolbar" className={className} onClick={() => setCustomizing(true)} aria-haspopup="dialog">
      <AdjustmentsHorizontalIcon className="h-4 w-4" aria-hidden />
      {t('customize')}
    </Button>
  )

  return (
    <div className="stagger-enter space-y-6">
      <TopBarAction>
        {customize()}
        {primary && <Button size="toolbar" asChild>{leadElement(primary, 'max-w-[40ch] truncate')}</Button>}
      </TopBarAction>
      {weekly.dialog}

      <section>
        <p className="text-xs font-medium text-muted-foreground">{capitalize(dateLine)}</p>
        <div role="status" aria-live="polite">
          <h2 className="mt-1.5 text-xl text-strong">
            {incomplete
              ? tHem('headline_incomplete')
              : urgentThings > 0
                ? tHem('headline_urgent_only', { urgent: urgentThings })
                : starting
                  ? tHem('headline_not_started')
                  : t('headline_calm')}
          </h2>
        </div>
        {incomplete ? (
          <div className="mt-1.5 flex max-w-[560px] flex-wrap items-baseline gap-x-2 text-[13px] text-muted-foreground">
            <span>{tHem('incomplete_body')}</span>
            <button type="button" className="text-foreground underline underline-offset-[3px]" onClick={() => router.refresh()}>
              {tCommon('retry')}
            </button>
          </div>
        ) : (
          starting && clearBody && !inBlocks.bank && <div className="mt-1.5 max-w-[560px] text-[13px] text-muted-foreground">{clearBody}</div>
        )}
        {/* The offers have their link in the line; the other steps are the page's button. */}
        {(step?.kind === 'connect_ai' || step?.kind === 'weekly') && (
          <HemNextStep step={step} rest={countThings(rows)} onWeekly={weekly.open} bookHref={DECISION_INBOX_PATH} />
        )}
      </section>

      {afterHeadline && <HemPrimaryTaken.Provider value={primary !== null}>{afterHeadline}</HemPrimaryTaken.Provider>}

      {urgent.length > 0 && (
        <section aria-label={tHem('first_title')}>
          <ul className="@container -mx-2 border-t-hairline">
            {urgent.map((row, index) =>
              row.embed
                ? <li key={row.key} id={anchorOf(row, index)} className="px-1">{row.embed}</li>
                : <ListRow key={row.key} row={row} todayIso={todayIso} t={tHem} id={anchorOf(row, index)} />,
            )}
          </ul>
        </section>
      )}

      <Link
        href={DECISION_INBOX_PATH}
        className="group flex min-h-11 items-center gap-3 rounded-lg bg-control px-4 py-2 text-[13px] text-strong shadow-raised transition-shadow duration-150 hover:shadow-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
      >
        <InboxIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 tabular-nums">
          {inboxCount === null ? t('inbox') : t('inbox_count', { count: inboxCount })}
        </span>
        <span className="font-medium">{t('inbox_open')}</span>
      </Link>

      {primary && (
        <div className="md:hidden">
          <PhoneStartButton lead={primary} />
        </div>
      )}

      {(other.length > 0 || data.hasDrafts) && <OtherRows rows={other} todayIso={todayIso} resume={resume} />}

      <div className="@container">
        {chosen.length > 0 ? (
          <div className="grid grid-cols-1 gap-x-12 @2xl:grid-cols-2">
            {hemBlockRows(shown).map(({ id, full }) => (
              <section key={id} aria-label={t(`block_${id}`)} className={cn('min-w-0 border-t-hairline py-6', full && '@2xl:col-span-2')}>
                {data.blocks[id] ?? <HemBlockSkeleton id={id} />}
              </section>
            ))}
          </div>
        ) : (
          <p className="border-t-hairline py-6 text-[13px] text-muted-foreground">{t('blocks_none')}</p>
        )}
        <HemPages
          pages={pages}
          onRemove={(url) => void changePages({ remove: url })}
          onBuild={() => setBuilding('pick')}
          onLink={() => setBuilding('link')}
          customize={customize('md:hidden')}
          failure={pagesFailure ?? (data.unread ? t('choices_failed') : null)}
        />
      </div>

      {connections(inBlocks)}

      {customizing && (
        <HemCustomize
          choice={choice}
          failure={choiceFailure}
          onChange={(next) => void storeChoice(next)}
          onClose={() => setCustomizing(false)}
          onBuild={() => {
            setCustomizing(false)
            setBuilding('pick')
          }}
        />
      )}
      {building && (
        <HemPageDialog
          start={building}
          claude={data.claude}
          company={company ? { id: company.id, name: company.name } : null}
          onAdd={(page) => void changePages({ add: page })}
          onHandedOff={handedOff}
          onClose={() => setBuilding(null)}
        />
      )}
    </div>
  )
}
