'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ChevronDownIcon, ChevronRightIcon } from '@/components/icons'
import useSWR from 'swr'
import { useTheme } from 'next-themes'
import { useBookingScreenEnabled, useCompany } from '@/contexts/CompanyContext'
import { toBookDoor } from '@/lib/bookkeeping/to-book'
import { useBranding } from '@/lib/branding/brand-context'
import { useFormat } from '@/lib/hooks/use-format'
import { AI_CLIENTS } from '@/lib/onboarding/ai-clients'
import { yearsOfBooks } from '@/lib/onboarding/books-years'
import { unfinishedBank } from '@/lib/bank-sync/company-bank-state'
import { booksVerdict, hasBankFeed } from '@/lib/onboarding/checklist'
import { BRANCH_PROVIDERS } from '@/lib/onboarding-journey/branch'
import { moreYearsHref } from '@/lib/providers/more-years-link'
import { AI_TASK_LABEL_KEY, aiTaskHref, foundTasksStartOpen, listAiTasks, type AiTaskCategory } from '@/lib/worklist/ai-task'
import type { WorklistCounts } from '@/lib/worklist/types'
import { AiTaskAction } from '@/components/dashboard/AiTaskAction'
import { InkText } from '@/components/onboarding/journey/ink'
import { Confetti } from '../ui/Confetti'
import { AgentChips } from '../ui/AgentChips'
import { FactsImport } from '../ui/FactsImport'
import { CHANGE_LINK_CLASS } from '../ui/Sentence'
import { useAiConnection } from '../ui/use-ai-connection'
import { usePaletteLabel } from '@/components/theme/use-palette-label'
import type { BooksCtx } from '../context'
import { Button } from '@/components/ui/button'

async function fetchWorklistCounts(): Promise<WorklistCounts> {
  const res = await fetch('/api/worklist/counts')
  if (!res.ok) throw new Error(`/api/worklist/counts ${res.status}`)
  return ((await res.json()) as { data: WorklistCounts }).data
}

/**
 * Klart: a few flecks let go, whether the bookkeeping is running (the same
 * sentences Kom igång and Hem use), the card of what got connected, the three
 * agent chips, then what the app already found to do (open when bank rows
 * wait to be booked, otherwise folded until asked; each row opens the page
 * in the app or hands the row to a connected agent), and the door to Hem.
 * A history longer than one run may fetch gets a line under the card with the
 * way to the rest of its years.
 *
 * The sources arrangement shows the card and the door only: its AI step has
 * the chips, and Hem names the first thing to do, so the found rows are not
 * listed here and the door stays in view under the card.
 */
export function DoneStep({ ctx, onLeave, leaving }: {
  ctx: BooksCtx
  /** Leaves the act; `href` is where to land (Hem by default). */
  onLeave: (outcome: 'done', href?: string) => void
  leaving: boolean
}) {
  const t = useTranslations('books')
  const d = useTranslations('dashboard')
  const tCommon = useTranslations('common')
  const tHem = useTranslations('hem')
  const tSetup = useTranslations('initial_setup')
  const tBankState = useTranslations('bank_state')
  const { theme } = useTheme()
  const paletteLabel = usePaletteLabel()
  const { company } = useCompany()
  const { appName } = useBranding()
  const { formatDateLong } = useFormat()
  const { findings, findingsFailed, loadingFindings, state } = ctx
  const bookingScreen = useBookingScreenEnabled()
  // null until the toggle is clicked: the list then follows what it holds (foundTasksStartOpen).
  const [toggled, setToggled] = useState<boolean | null>(null)
  const sourcesFlow = ctx.flags.sourcesFlow === true
  // The found rows are the only reader: the sources arrangement does not ask (null key).
  const { data: worklist, isValidating, error, mutate } = useSWR(
    sourcesFlow ? null : (['worklist-counts', company?.id ?? null] as const),
    fetchWorklistCounts,
  )
  // A bank row task opens where every "book these" link leads (Att bokföra with the booking screen).
  const taskHref = (category: AiTaskCategory) => {
    const href = aiTaskHref(category, worklist?.inboxHref)
    return category === 'book_transaction' ? toBookDoor(bookingScreen, href) : href
  }
  const refetch = useCallback(() => {
    void mutate()
  }, [mutate])
  const { connection, connected, preferredClient, onConnect } = useAiConnection(findings)
  const connectionKey = connected.join(',')
  const tasks = worklist && !error ? listAiTasks(worklist.counts) : []
  const open = toggled ?? foundTasksStartOpen(tasks)

  // Refresh the same queue Hem uses when OAuth finishes or the user returns
  // from their agent (SWR revalidates on focus). Do not keep offering work
  // they have already completed.
  useEffect(() => {
    if (connectionKey) refetch()
  }, [connectionKey, refetch])

  const b = findings?.books
  // Nothing is claimed while the findings are read (what is held may be from
  // before the bank was connected), or when the last read failed.
  const verdict = findings && !loadingFindings && !findingsFailed
    ? booksVerdict({
        bookedHere: findings.books.bookedHere,
        hasBankFeed: hasBankFeed({ activeBankConnections: findings.bank.connected ? 1 : 0, transactionCount: findings.bank.transactions }),
      })
    : null
  const unfinished = unfinishedBank(findings?.bank.state)
  const bankAnswer = findings?.bank.connected
    ? findings.bank.bankName ?? t('answer_connected')
    : unfinished?.bankName
      ? `${unfinished.bankName} · ${tBankState(`status_${unfinished.kind}`)}`
      : t('card_not_connected')
  // The third value draws the chosen main colour before the row's value.
  const rows: [string, string, boolean?][] = [
    [
      t('card_books'),
      b && b.entries > 0
        ? t('card_books_value', { count: b.entries, years: yearsOfBooks(b) })
        : state.path === 'fresh'
          ? t('answer_fresh')
          : t('card_books_none'),
    ],
    [t('card_bank'), bankAnswer],
    [t('card_skv'), findings?.skv.connected ? t('answer_connected') : t('card_not_connected')],
  ]
  if (sourcesFlow) {
    const names = connected.map((id) => AI_CLIENTS.find((c) => c.id === id)?.name ?? id)
    rows.splice(2, 0, [t('card_ai'), names.length > 0 ? names.join(', ') : connection.connected ? t('ai_agent') : t('card_not_connected')])
  }
  const modeKey = theme === 'dark' ? 'theme_dark' : theme === 'light' ? 'theme_light' : 'theme_system'
  rows.push([t('card_look'), `${paletteLabel} · ${tCommon(modeKey)}`, true])
  const { yearsLeft } = state
  const next = findings?.skv.nextDeadlines[0]
  if (next) rows.push([t('card_next'), `${t(`deadline_${next.type}`)} ${formatDateLong(next.dueDate)}`])

  return (
    <div className="jny-qstep bks-done" style={{ position: 'relative' }}>
      <Confetti />
      <h1 className="jny-qtitle">
        <InkText text={t('done_title', { name: company?.name?.split(' ')[0] ?? '' })} />
      </h1>
      {verdict && (
        <p className="done-sub">{verdict === 'running' ? tSetup('completed_verdict') : tHem('headline_not_started')}</p>
      )}
      <div className="jny-card">
        <div className="jny-card-name">{company?.name}</div>
        <dl>
          {rows.map(([k, v, swatch], i) => (
            <CardRow key={k} label={k} value={v} swatch={swatch} delay={250 + i * 140} />
          ))}
        </dl>
      </div>

      {yearsLeft ? (
        <p className="found-note">
          {t('done_years_left', {
            count: yearsLeft.count,
            provider: BRANCH_PROVIDERS.find((p) => p.id === yearsLeft.provider)?.name ?? t('provider_generic'),
          })}{' '}
          <Button variant="link" className={CHANGE_LINK_CLASS} disabled={leaving} onClick={() => onLeave('done', moreYearsHref(yearsLeft.provider))}>
            {t('done_years_left_action')}
          </Button>
        </p>
      ) : null}

      {!sourcesFlow && (
        <>
          <h2 className="agent-title">{t('ai_title')}</h2>
          <p className="agent-lead">{t('ai_lead')}</p>
          <AgentChips connection={connection} onConnect={onConnect} />
          {/* Once an AI is connected: let it tell Accounted what it already remembers (skill company-facts-import). */}
          <FactsImport clients={connected} preferredClient={preferredClient} disabled={leaving} />
        </>
      )}

      {sourcesFlow ? null : error ? (
        <p className="found-note" role="alert">
          {t('ai_handoff_failed')}{' '}
          <Button variant="ghost" className="text-muted-foreground" onClick={refetch} disabled={isValidating}>
            {t('ai_handoff_retry')}
          </Button>
        </p>
      ) : tasks.length > 0 && (
        <div className="found">
          <Button variant="ghost" className="found-toggle gap-2 text-muted-foreground" aria-expanded={open} onClick={() => setToggled(!open)}>
            {t('tasks_found', { count: tasks.length })}
            <ChevronDownIcon aria-hidden="true" className="size-3.5 chev" />
          </Button>
          {open && (
            <ul className="found-list">
              {tasks.map((task) => (
                <li key={task.category} className="found-row">
                  <span className="l">
                    {d(AI_TASK_LABEL_KEY[task.category])}
                    <span className="n">{task.count}</span>
                  </span>
                  <span className="a">
                    <Button variant="outline" disabled={leaving} onClick={() => onLeave('done', taskHref(task.category))}>
                      {t('task_open')}
                    </Button>
                    <AiTaskAction
                      clients={connected}
                      task={task}
                      preferredClient={preferredClient}
                      onOpen={() => onLeave('done')}
                      disabled={leaving}
                    />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Without the sources arrangement the door is a quiet link: the chips and the found rows are what this step is for. */}
      <div className="done-door">
        {sourcesFlow ? (
          <Button size="lg" disabled={leaving} onClick={() => onLeave('done')}>
            {t('open_app', { appName })}
          </Button>
        ) : (
          <Button variant="ghost" className="gap-1 text-muted-foreground" disabled={leaving} onClick={() => onLeave('done')}>
            {t('open_app', { appName })}
            <ChevronRightIcon className="size-[13px]" aria-hidden="true" />
          </Button>
        )}
      </div>
    </div>
  )
}

function CardRow({ label, value, swatch, delay }: { label: string; value: string; swatch?: boolean; delay: number }) {
  const [on, setOn] = useState(false)
  useEffect(() => {
    const id = window.setTimeout(() => setOn(true), delay)
    return () => window.clearTimeout(id)
  }, [delay])
  return (
    <div className={`jny-card-row${on ? ' is-on' : ''}`}>
      <dt>{label}</dt>
      <dd>
        {swatch && <span className="done-sw" aria-hidden="true" />}
        {value}
      </dd>
    </div>
  )
}
