'use client'

import { useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { pinCompany, startInAi, type StartOutcome, type StartPrompt } from '@/components/skills/run'
import { trackInstructions } from '@/components/skills/track'
import { useRoutineTranslate } from '@/components/skills/use-routine-translate'
import { Button } from '@/components/ui/button'
import { DrawnCheck } from '@/components/ui/done-chip'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { ROUTINE_DAYS, routineWhen, type RoutineDay, type WeeklyRun } from '@/lib/agent-skills/routine'
import { useFormat } from '@/lib/hooks/use-format'
import type { AI_CLIENTS } from '@/lib/onboarding/ai-clients'
import type { FirstThingFacts } from '@/lib/onboarding/first-thing-facts'
import { MIGRATION_PROVIDERS } from '@/lib/providers/catalog'
import type { MoveReceipt } from '@/lib/providers/move-receipt'
import { saveUiState } from '@/lib/ui-state/client'
import { AI_TASK_LABEL_KEY, type AiTask } from '@/lib/worklist/ai-task'
import { AgentConnectMenu } from './AgentConnectMenu'
import { useRefreshWhile } from './use-refresh-while'

// Shown only when the clipboard said no, and it brings the Skills page's stylesheet: loaded then.
const CopyIcon = dynamic(() => import('@/components/skills/CopyIcon').then((m) => m.CopyIcon), { ssr: false })

/** The times offered in the sentence; another one is chosen in Claude. */
const TIMES = ['07:00', '09:00', '12:00', '16:00'] as const

const TITLE_CLASS = 'text-xl font-medium text-strong text-balance'
const WHY_CLASS = 'mt-1 max-w-[460px] text-[13px] leading-6 text-muted-foreground text-balance'
const ACTIONS_CLASS = 'mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2'

/** The AI the work is handed to. */
export interface FirstRunClient {
  info: (typeof AI_CLIENTS)[number]
  /**
   * Its connection starts in this company, so the request can be typed into
   * the chat without naming one. Otherwise the request names the company and
   * is copied: a company never travels in a link (lib/onboarding/ai-clients.ts).
   */
  bound: boolean
}

/**
 * One fact on a line of its own: what it is to the left, how it stands to the
 * right. `mark` keeps the place of the check: the number of the one to draw
 * for what is done, 'none' for a row beside them that is not.
 */
function FactRow({ label, value, mark }: { label: string; value: ReactNode; mark?: number | 'none' }) {
  return (
    <li className="flex min-h-9 items-center gap-2.5 border-b-hairline py-1.5 text-[13px]">
      {/* Each check draws a moment after the one before it. */}
      {typeof mark === 'number' && <DrawnCheck delayMs={150 + mark * 120} />}
      {mark === 'none' && <span className="w-4 shrink-0" aria-hidden />}
      <span className={typeof mark === 'number' ? 'text-foreground' : 'shrink-0 text-muted-foreground'}>{label}</span>
      <span className="min-w-0 flex-1 text-right tabular-nums text-foreground text-balance">{value}</span>
    </li>
  )
}

/** What is in place already, only what is and in numbers, and the next deadline under it. */
function DoneRows({ facts, books, moveReceipt }: { facts: FirstThingFacts; books: boolean; moveReceipt: MoveReceipt | null }) {
  const t = useTranslations('dashboard')
  const tHem = useTranslations('hem')
  const { formatDateLong } = useFormat()
  const { open, total } = facts.bankRows
  const booked = Math.max(0, total - open)

  const rows: { key: string; label: string; value: string }[] = []
  if (books) {
    const sources = moveReceipt?.sources ?? []
    const provider = sources.length === 1 ? MIGRATION_PROVIDERS.find((p) => p.id === sources[0].id) : undefined
    const vouchers = sources.reduce((sum, source) => sum + source.vouchers, 0)
    const years = sources.reduce((sum, source) => sum + source.years, 0)
    rows.push({
      key: 'books',
      label: provider ? t('first_thing_row_books_from', { source: provider.name }) : t('first_thing_in_books'),
      value: vouchers > 0 ? t('first_thing_row_books_value', { vouchers, years }) : t('first_thing_row_books_in'),
    })
  }
  rows.push({
    key: 'bank',
    label: t('first_thing_in_bank'),
    value: booked > 0 ? t('first_thing_row_bank_done', { booked, total }) : t('first_thing_row_bank_new', { total }),
  })
  if (facts.skatteverketConnected) rows.push({ key: 'skv', label: 'Skatteverket', value: t('first_thing_row_connected') })

  return (
    <ul className="mb-9 w-full max-w-[400px] border-t-hairline text-left" aria-label={t('first_thing_in_label')}>
      {rows.map((row, index) => (
        <FactRow key={row.key} label={row.label} value={row.value} mark={index} />
      ))}
      {facts.nextDeadline && (
        <FactRow label={tHem('next_deadline')} value={`${facts.nextDeadline.title}, ${formatDateLong(facts.nextDeadline.dueDate)}`} mark="none" />
      )}
    </ul>
  )
}

const INLINE_SELECT =
  // As wide as the chosen word where the browser can (field-sizing), so it sits in the sentence.
  'cursor-pointer appearance-none rounded-sm border-0 border-b border-dashed border-muted-foreground bg-transparent p-0 text-center text-foreground [field-sizing:content] pointer-coarse:py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70'

/** The day and the time as words in the sentence itself, each one a choice. */
function useWhenInSentence(choice: WeeklyRun, onChange: (next: WeeklyRun) => void) {
  const tSkills = useTranslations('skills_registry')
  return {
    day: () => (
      <select className={INLINE_SELECT} aria-label={tSkills('routine_day')} value={choice.day} onChange={(e) => onChange({ ...choice, day: e.target.value as RoutineDay })}>
        {ROUTINE_DAYS.map((day) => <option key={day} value={day}>{tSkills(`routine_days.${day}`)}</option>)}
      </select>
    ),
    time: () => (
      <select className={INLINE_SELECT} aria-label={tSkills('routine_time')} value={choice.time} onChange={(e) => onChange({ ...choice, time: e.target.value })}>
        {TIMES.map((time) => <option key={time} value={time}>{time}</option>)}
      </select>
    ),
  }
}

/**
 * Hands the bank rows to the person's AI: a chat opens with the request typed
 * in, and the person sends it. `weekly` also asks Claude to do it every week
 * from then on; Claude shows the schedule and the person confirms it there.
 * Claude writes the company it was given into the schedule itself, so the
 * request typed in through the link names none.
 */
function useFirstRun(client: FirstRunClient | null) {
  const t = useTranslations('dashboard')
  const tSkills = useTranslations('skills_registry')
  const translate = useRoutineTranslate()
  const company = useCompanyOptional()?.company ?? null
  const [choice, setChoice] = useState<WeeklyRun>({ day: 'mon', time: '07:00' })
  const [sent, setSent] = useState<{ weekly: boolean; prompt: StartPrompt; outcome: StartOutcome | null } | null>(null)
  useRefreshWhile(sent !== null)

  function start(weekly: boolean) {
    if (!client) return
    const request = weekly
      ? t('first_thing_weekly_prompt', { when: routineWhen({ ...choice, cadence: 'weekly' }, translate) })
      : t('first_thing_book_prompt')
    const prompt = company
      ? pinCompany(request, tSkills('prompt_company_pin', { company: company.name, companyId: company.id }))
      : { bare: request, pinned: request }
    trackInstructions(weekly ? 'instructions_routine_opened' : 'instructions_start_clicked', {
      item: 'bookkeep', kind: 'workflow', client: client.info.id, target: 'web', surface: 'hem', ...(weekly ? { cadence: 'weekly' } : {}),
    })
    setSent({ weekly, prompt, outcome: null })
    // Called straight from the click, so the new tab opens inside the gesture and is not blocked.
    void startInAi(client.info.id, 'web', prompt, client.bound).then((outcome) => setSent({ weekly, prompt, outcome }))
    if (weekly && company) {
      // Safe to ignore: a lost save only means the next run is not named here, and the weekly run is offered again.
      saveUiState({
        weekly_run_answered: { [company.id]: new Date().toISOString() },
        weekly_run_choice: { [company.id]: choice },
      }).then(undefined, () => undefined)
    }
  }

  return { choice, setChoice, sent, start }
}

type FirstRun = ReturnType<typeof useFirstRun>

/**
 * After the hand-off: what to press in the AI, until what it prepared is on
 * this page. Without `bookHref` no rows wait, so none are said to be coming.
 */
function Waiting({ client, run, bookHref }: { client: FirstRunClient; run: FirstRun; bookHref: string | null }) {
  const t = useTranslations('dashboard')
  const tHem = useTranslations('hem')
  const tSkills = useTranslations('skills_registry')
  if (!run.sent) return null
  const { weekly, prompt, outcome } = run.sent
  const how = client.bound ? 'filled' : outcome === 'copy_failed' ? 'uncopied' : 'copied'
  return (
    <>
      <h2 id="hem-first-thing-title" className={TITLE_CLASS}>{t('first_thing_wait_title', { client: client.info.name })}</h2>
      <p className={WHY_CLASS} role="status">
        {t(`first_thing_wait_${how}`, { weekly: weekly ? 'yes' : 'no' })}
        {bookHref && ` ${t('first_thing_wait_after', { client: client.info.name })}`}
      </p>
      {how === 'uncopied' && (
        <div className="mt-3 flex max-w-[460px] items-start gap-2 text-left text-xs text-muted-foreground">
          <p className="min-w-0 flex-1" data-ph-mask="">{prompt.pinned}</p>
          <CopyIcon text={prompt.pinned} label={tSkills('routine_copy')} />
        </div>
      )}
      <div className={ACTIONS_CLASS}>
        <Button type="button" variant="outline" size="toolbar" onClick={() => run.start(weekly)}>
          {t('first_thing_wait_again', { client: client.info.name })}
        </Button>
        {bookHref && (
          <Button asChild variant="link">
            <Link href={bookHref}>{tHem('step_prepare_self')}</Link>
          </Button>
        )}
      </div>
      {outcome === 'prefilled_copied' && <p className="mt-2 text-xs text-muted-foreground">{tSkills('prefilled_backup')}</p>}
    </>
  )
}

function ClientLogo({ client }: { client: FirstRunClient }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={client.info.logo} alt="" className="h-3.5 w-3.5 rounded-full" />
}

/**
 * The bank rows as the first thing: what is in place already, how many rows
 * are left, and one button. With Claude connected the button hands them over
 * for now and for every week, on the day and time chosen in the sentence;
 * another client takes them this once. Rows an agent has just been through
 * are the person's own to decide, and so are all of them without one.
 */
export function HemFirstRun({ client, agentConnected, facts, last, books, moveReceipt, bookHref }: {
  client: FirstRunClient | null
  /** Any agent is connected, also one no chat can be opened in. */
  agentConnected: boolean
  facts: FirstThingFacts
  /** Nothing but what can wait is left once the rows are booked. */
  last: boolean
  /** Imported books are in. */
  books: boolean
  moveReceipt: MoveReceipt | null
  /** The list where the rows are booked by hand. */
  bookHref: string
}) {
  const t = useTranslations('dashboard')
  const tHem = useTranslations('hem')
  const tSkills = useTranslations('skills_registry')
  // Never a second schedule beside the one already asked for.
  const canWeekly = client?.info.id === 'claude' && !facts.weekly
  const [weekly, setWeekly] = useState(true)
  const run = useFirstRun(client)
  const when = useWhenInSentence(run.choice, run.setChoice)

  if (client && run.sent) return <Waiting client={client} run={run} bookHref={bookHref} />

  const { open, total } = facts.bankRows
  const byHand = !client || facts.justPrepared
  const everyWeek = canWeekly && weekly

  return (
    <>
      <DoneRows facts={facts} books={books} moveReceipt={moveReceipt} />
      <h2 id="hem-first-thing-title" className={TITLE_CLASS}>
        {t('first_thing_rows_title', { count: open, fresh: open >= total ? 'yes' : 'no', last: last ? 'yes' : 'no' })}
      </h2>
      {byHand ? (
        <>
          <p className={WHY_CLASS}>
            {facts.justPrepared ? t('first_thing_rows_own', { count: open }) : agentConnected ? t('first_thing_book_why') : t('first_thing_rows_no_ai')}
          </p>
          <div className={ACTIONS_CLASS}>
            <Button asChild size="toolbar">
              <Link href={bookHref}>{t('first_thing_rows_book', { count: open })}</Link>
            </Button>
            {!agentConnected && (
              <AgentConnectMenu>
                <Button type="button" variant="link">{t('first_thing_connect_ai')}</Button>
              </AgentConnectMenu>
            )}
          </div>
        </>
      ) : (
        <>
          <p className={WHY_CLASS}>
            {everyWeek ? t.rich('first_thing_rows_weekly', { client: client.info.name, ...when }) : t('first_thing_rows_once', { client: client.info.name })}
          </p>
          <div className={ACTIONS_CLASS}>
            <Button type="button" size="toolbar" onClick={() => run.start(everyWeek)}>
              <ClientLogo client={client} />
              {t('first_thing_ai_start', { client: client.info.name })}
            </Button>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-x-4">
            {canWeekly && (
              <Button type="button" variant="link" onClick={() => setWeekly((on) => !on)}>
                {weekly ? t('first_thing_only_once') : t('first_thing_weekly_too', { day: tSkills(`routine_days.${run.choice.day}`) })}
              </Button>
            )}
            <Button asChild variant="link">
              <Link href={bookHref}>{tHem('step_prepare_self')}</Link>
            </Button>
          </div>
          {everyWeek && <p className="mt-1 text-xs text-muted-foreground">{t('first_thing_weekly_plan')}</p>}
        </>
      )}
    </>
  )
}

/**
 * The bank rows are booked and nothing else needs the person today: said as
 * the end of the day's work, with when it happens next. The next run is named
 * only once a scheduled run has reached Accounted (FirstThingFacts.nextRun);
 * until then the page says what the schedule still hangs on.
 */
export function HemCaughtUp({ client, agentConnected, facts, later }: {
  client: FirstRunClient | null
  agentConnected: boolean
  facts: FirstThingFacts
  /** What can wait: the papers that are missing or not gone through, with where each is handled. */
  later: (AiTask & { href: string })[]
}) {
  const t = useTranslations('dashboard')
  const tHem = useTranslations('hem')
  const tSkills = useTranslations('skills_registry')
  const { dateTime, formatDateLong } = useFormat()
  const run = useFirstRun(client)
  const when = useWhenInSentence(run.choice, run.setChoice)
  const claude = client?.info.id === 'claude' ? client : null

  if (claude && run.sent) return <Waiting client={claude} run={run} bookHref={null} />

  const { weekly, nextRunDay } = facts
  const day = weekly ? tSkills(`routine_days.${weekly.day}`) : ''
  let why: ReactNode = t('first_thing_done_plain')
  let offer: ReactNode = null
  let plan = false
  if (weekly && nextRunDay) why = t('first_thing_done_weekly', { day })
  else if (weekly) why = t('first_thing_done_unseen', { day, time: weekly.time })
  else if (claude) {
    why = t.rich('first_thing_done_offer', when)
    plan = true
    offer = (
      <Button type="button" variant="outline" size="toolbar" onClick={() => run.start(true)}>
        <ClientLogo client={claude} />
        {tSkills('routine_go')}
      </Button>
    )
  } else if (!agentConnected) {
    why = t('first_thing_done_no_ai')
    offer = (
      <AgentConnectMenu>
        <Button type="button" variant="outline" size="toolbar">{t('first_thing_connect_ai')}</Button>
      </AgentConnectMenu>
    )
  }

  return (
    <>
      <span className="mb-3 [&>svg]:h-7 [&>svg]:w-7"><DrawnCheck /></span>
      <h2 id="hem-first-thing-title" className={TITLE_CLASS}>{t('first_thing_done_title')}</h2>
      <p className={WHY_CLASS}>{why}</p>
      {offer && <div className={ACTIONS_CLASS}>{offer}</div>}
      {plan && <p className="mt-2 text-xs text-muted-foreground">{t('first_thing_weekly_plan')}</p>}
      <ul className="mt-9 w-full max-w-[400px] border-t-hairline text-left">
        {weekly && nextRunDay && (
          <FactRow
            label={t('first_thing_done_next')}
            value={t('first_thing_done_next_at', {
              date: dateTime(new Date(`${nextRunDay}T12:00:00Z`), { weekday: 'long', day: 'numeric', month: 'long' }),
              time: weekly.time,
            })}
          />
        )}
        <FactRow label={t('first_thing_done_today')} value={t('first_thing_done_vouchers', { count: facts.bookedToday })} />
        {later.map((task) => (
          <FactRow
            key={task.category}
            label={t('first_thing_done_later')}
            value={
              <Link href={task.href} className="underline underline-offset-[3px]">
                {t(AI_TASK_LABEL_KEY[task.category])}: {task.count}
              </Link>
            }
          />
        ))}
        {facts.nextDeadline && (
          <FactRow label={tHem('next_deadline')} value={`${facts.nextDeadline.title}, ${formatDateLong(facts.nextDeadline.dueDate)}`} />
        )}
      </ul>
    </>
  )
}
