'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon, LightBulbIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/info-tooltip'
import { useToast } from '@/components/ui/use-toast'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { OpenSuggestion } from '@/lib/suggestions/types'

/**
 * The Förslag cards in Att göra: one per open suggestion (at most three,
 * ranked; lib/suggestions/list.ts), the same records the customer's agent
 * finds in its briefing. The question is the record's title in the viewer's
 * language (useProposalTitle), as the approval queue shows every staged
 * operation's; the reason is the record's own plain Swedish, and the chrome
 * around them is translated. Each card is one line: the question with the
 * reason as its hover hint, Ja, and a menu with the two ways to say no.
 *
 * The three answers go through the doors every staged operation has, so an
 * answer here and an answer in chat are the same decision:
 *   Ja          approves the pending operation (the commit route), which
 *               switches the package and writes the receipt and the dated
 *               line in behandlingshistorik; the menu refreshes.
 *   Inte nu     rejects it with the reason "Inte nu": asked again in 30 days.
 *   Visa aldrig rejects it with the reason "Visa aldrig": never asked again.
 * (The database reads the reason, migration 20261016200600.)
 *
 * A rule for automatic booking (create_grant, lib/grants) hands posting
 * authority to agents, so its Ja first asks for a confirmation that says
 * what the rule lets through, as every high-risk approval does.
 */

type Answer = 'yes' | 'not_now' | 'never'

/** The rejection reasons the database reads as snooze and decline. */
const REJECTION_REASON: Record<Exclude<Answer, 'yes'>, string> = {
  not_now: 'Inte nu',
  never: 'Visa aldrig',
}

export function SuggestionCards({
  suggestions,
  onResolved,
}: {
  suggestions: OpenSuggestion[]
  /** Called with the suggestion once it is answered; the parent drops it and refetches the counts. */
  onResolved: (suggestion: OpenSuggestion) => void
}) {
  const t = useTranslations('dashboard')
  const tCommon = useTranslations('common')
  const proposalTitle = useProposalTitle()
  const router = useRouter()
  const { toast } = useToast()
  const [busy, setBusy] = useState<{ id: string; answer: Answer } | null>(null)
  const [confirming, setConfirming] = useState<OpenSuggestion | null>(null)
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()

  /** Answers the suggestion; returns why it failed, null when it went through. */
  async function answer(suggestion: OpenSuggestion, choice: Answer): Promise<string | null> {
    clearRowFailure()
    setBusy({ id: suggestion.suggestion_id, answer: choice })
    try {
      const id = suggestion.pending_operation_id
      const res =
        choice === 'yes'
          ? await fetch(`/api/pending-operations/${id}/commit`, { method: 'POST' })
          : await fetch(`/api/pending-operations/${id}/reject`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rejection_category: 'other', rejection_reason: REJECTION_REASON[choice] }),
            })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || json?.error) {
        return `${t('suggestion_failed_toast')}: ${getErrorMessage(json, { statusCode: res.status })}`
      }
      toast({
        title:
          choice === 'yes'
            ? t('suggestion_accepted_toast')
            : choice === 'not_now'
              ? t('suggestion_snoozed_toast')
              : t('suggestion_declined_toast'),
      })
      onResolved(suggestion)
      // An approved switch changes what the menu shows.
      if (choice === 'yes') router.refresh()
      return null
    } catch {
      // A request that never answered: said where the answer was given.
      return t('suggestion_failed_toast')
    } finally {
      setBusy(null)
    }
  }
  // A row's own answer that failed says so under that row (RowFailure), never in a toast.
  async function answerInRow(suggestion: OpenSuggestion, choice: Answer) {
    const failed = await answer(suggestion, choice)
    if (failed) failRow(suggestion.suggestion_id, failed)
  }


  return (
    <div>
      {suggestions.map((s) => {
        const working = busy?.id === s.suggestion_id
        const titleId = `suggestion-${s.suggestion_id}`
        return (
          <div
            key={s.suggestion_id}
            role="group"
            aria-labelledby={titleId}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b-hairline px-1 py-3.5"
          >
            <span className="w-[18px] shrink-0 text-muted-foreground" aria-hidden>
              <LightBulbIcon className="h-[15px] w-[15px]" />
            </span>
            <p id={titleId} className="min-w-0 flex-1 text-[13px]">
              {s.reason ? (
                // The reason is the question's hover (and focus) hint. A
                // tooltip, not a title attribute: the reason names the
                // counterparty, and replays record attributes unmasked.
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      tabIndex={0}
                      className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    >
                      {proposalTitle(s)}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" align="start" className="max-w-sm" data-ph-mask="">
                    {s.reason}
                  </TooltipContent>
                </Tooltip>
              ) : (
                proposalTitle(s)
              )}
            </p>
            <Button
              className="shrink-0"
              loading={working && busy?.answer === 'yes'}
              disabled={working}
              onClick={() => (s.operation_type === 'create_grant' ? setConfirming(s) : void answerInRow(s, 'yes'))}
            >
              {t('suggestion_yes')}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  disabled={working}
                  aria-label={tCommon('more_options')}
                >
                  <EllipsisHorizontalIcon className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void answerInRow(s, 'not_now')}>{t('suggestion_not_now')}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void answerInRow(s, 'never')}>{t('suggestion_never')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <RowFailure className="basis-full pl-[30px]">{failureFor(s.suggestion_id)}</RowFailure>
          </div>
        )
      })}
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={t('suggestion_grant_confirm_title')}
        description={
          confirming
            ? `${proposalTitle(confirming)} ${t(
                // A rule for a supplier's invoices (create_grant:supplier-<id>) says what it books.
                confirming.suggestion_key.startsWith('create_grant:supplier-')
                  ? 'suggestion_grant_confirm_description_supplier'
                  : 'suggestion_grant_confirm_description',
              )}`
            : undefined
        }
        confirmLabel={t('suggestion_grant_confirm')}
        onConfirm={async () => (confirming ? answer(confirming, 'yes') : null)}
      />
    </div>
  )
}
