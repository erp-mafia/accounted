'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { SpinnerIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import AgentAvatar from '@/components/agent/AgentAvatar'
import { useAgentSheet } from '@/components/agent/AgentSheetProvider'
import { useAssistantReadsAvailable } from '@/contexts/CompanyContext'
import { getAccountName } from '@/lib/bookkeeping/client-account-names'
import { firstSentence, readLeavesMomsUnknown, type AssistantRead } from '@/lib/agent/categorize/read-shape'
import { readFitsBox, UNKNOWN_VAT_REVIEW_TREATMENT } from '@/lib/bookkeeping/proposal'
import { groupForAccount } from '@/lib/bookkeeping/template-groups'
import type { ReverseChargeKind } from '@/lib/bookkeeping/vat-entries'
import type { TransactionCategory, VatTreatment } from '@/types'

/**
 * The assistant's verdict inside the recommendation header of the review
 * dialog: one line, not a box. It reads the assistant's stored read of this
 * transaction (POST /api/agent/categorize answers with one, fetching only
 * when the list did not already hand it over) and says one of three things:
 * it agrees with the current pick, it suggests another booking with why and
 * one click to take it, or it found nothing that fits. Nothing books here.
 */
export interface AiProposalMeta {
  account: string
  confidence: number
  agreement: number | null
  modelConfidence: string | null
  source: string
}

/** What the assistant wants booked, complete enough to open a review on. */
export interface AssistantPick {
  account: string
  vat: VatTreatment | 'none'
  /** The basis box of a reverse charge the read named (ruta 21 or 22); absent books an EU service. */
  reverseChargeKind?: ReverseChargeKind | null
  category: TransactionCategory | null
  label: string
  /** The pick is a candidate whose moms is unknown (readLeavesMomsUnknown): it books with the underlag's moms. */
  vatUnknown?: boolean
}

type State =
  | { status: 'loading' }
  | { status: 'ready'; read: AssistantRead }
  /** No AI backend, a failed call, or a read that found nothing: the header stands alone. */
  | { status: 'silent' }

interface Props {
  transactionId: string
  /** Fetch when the dialog is open. */
  open: boolean
  /** Whether a receipt or invoice is matched: it changes what the loading line says. */
  hasUnderlag?: boolean
  /** The business account the dialog currently books to, for the agree check. */
  currentAccount?: string | null
  /** The reverse-charge box the dialog currently books, for the agree check (accounted#37). */
  currentBox?: ReverseChargeKind | null
  /** Take the pick as soon as it lands; off when the dialog already has a template of its own. */
  autoApply?: boolean
  /** Take the pick into the dialog: `auto` when it landed on its own, false when the person clicked Använd. */
  onTake: (pick: AssistantPick, opts: { auto: boolean }) => void
  /** Surface the read so the dialog can log a calibration sample on book. */
  onProposal?: (meta: AiProposalMeta) => void
  /** The stored read the list already has: shown at once, no fetch. */
  initial?: AssistantRead | null
  /**
   * The row's money is already booked as revenue (a clearing proposal: a
   * payout of sales booked on 1686): a pick that books it as revenue again
   * is neither shown nor taken.
   */
  hideRevenuePick?: boolean
}

/** The pick a read carries, complete enough to open a review on; null when the assistant found nothing. */
export function pickFromRead(read: AssistantRead): AssistantPick | null {
  if (!read.account) return null
  const label = read.candidates.find((c) => c.account === read.account)?.label ?? getAccountName(read.account)
  // Unknown moms is no reading of none: the pick keeps the rate its review
  // replaces with the underlag's moms.
  const vatUnknown = readLeavesMomsUnknown(read)
  return {
    account: read.account,
    vat: vatUnknown ? UNKNOWN_VAT_REVIEW_TREATMENT : (read.vat_treatment ?? 'none'),
    ...(vatUnknown ? { vatUnknown: true } : {}),
    reverseChargeKind: read.reverse_charge_kind ?? null,
    category: read.category,
    label,
  }
}

/** The pick books the row as revenue (a class 3 account). */
export function picksRevenue(pick: Pick<AssistantPick, 'account'>): boolean {
  return groupForAccount(pick.account) === 'revenue'
}

/** Where the read came from, for the calibration sample logged on book. */
export function proposalMetaFromRead(read: AssistantRead, pick: AssistantPick): AiProposalMeta {
  const source = read.from_candidate
    ? (read.candidates.find((c) => c.account === read.account)?.source ?? 'candidate')
    : 'category'
  return {
    account: pick.account,
    confidence: read.confidence,
    agreement: read.agreement,
    modelConfidence: read.model_confidence,
    source,
  }
}

const LINE_CLASS = 'flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground'

/** The assistant's one-line "working" status (avatar, spinner, text). Shared with the review dialog's own document read. */
export function AiStatusLine({ text }: { text: string }) {
  const { identity } = useAgentSheet()
  return (
    <div className={LINE_CLASS}>
      <AgentAvatar avatarId={identity.avatarId} size="xs" className="h-4 w-4 flex-none" alt="" />
      <SpinnerIcon className="h-3.5 w-3.5 flex-none animate-spin" aria-hidden="true" />
      {text}
    </div>
  )
}

export default function AiCategorizeProposal({
  transactionId,
  open,
  hasUnderlag = false,
  currentAccount,
  currentBox = null,
  autoApply = true,
  onTake,
  onProposal,
  initial = null,
  hideRevenuePick = false,
}: Props) {
  const t = useTranslations('tx_quick_review')
  const { identity } = useAgentSheet()
  const canAsk = useAssistantReadsAvailable()
  const [state, setState] = useState<State>(() => (initial ? { status: 'ready', read: initial } : { status: 'loading' }))
  const [expanded, setExpanded] = useState(false)
  // The pick is handed to the dialog once per read, so the person's later
  // edits are never clobbered by a re-render.
  const takenRef = useRef<string | null>(null)

  useEffect(() => {
    if (!open || initial || !canAsk) return
    let alive = true
    takenRef.current = null
    ;(async () => {
      try {
        const res = await fetch('/api/agent/categorize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transaction_id: transactionId }),
        })
        if (!alive) return
        const body = res.ok ? ((await res.json()) as { data?: AssistantRead }) : null
        if (!alive) return
        setState(body?.data ? { status: 'ready', read: body.data } : { status: 'silent' })
      } catch {
        if (alive) setState({ status: 'silent' })
      }
    })()
    return () => {
      alive = false
    }
  }, [open, transactionId, initial, canAsk])

  const reportedRef = useRef(false)
  useEffect(() => {
    if (state.status !== 'ready') return
    const read = state.read
    const pick = pickFromRead(read)
    if (!pick) return
    if (!reportedRef.current) {
      reportedRef.current = true
      onProposal?.(proposalMetaFromRead(read, pick))
    }
    // Only a pick with something behind it (a candidate, or a confident model
    // read) fills the dialog on its own; a low guess waits for the person.
    if (!autoApply || takenRef.current === pick.account || read.confidence < 0.5) return
    if (hideRevenuePick && picksRevenue(pick)) return
    takenRef.current = pick.account
    onTake(pick, { auto: true })
  }, [state, autoApply, hideRevenuePick, onTake, onProposal])

  const line = LINE_CLASS
  const mark = <AgentAvatar avatarId={identity.avatarId} size="xs" className="h-4 w-4 flex-none" alt="" />

  if (state.status === 'silent') return null
  // A company the route refuses is never asked, and shows what a refusal
  // shows: nothing.
  if (!canAsk && state.status === 'loading') return null
  if (state.status === 'loading') {
    return <AiStatusLine text={hasUnderlag ? t('ai_reading') : t('ai_looking')} />
  }

  const read = state.read
  const pick = pickFromRead(read)
  const why = read.reasoning ? (expanded ? read.reasoning : firstSentence(read.reasoning)) : ''
  const hasMore = !!read.reasoning && why !== read.reasoning.trim()
  const more = hasMore ? (
    <button type="button" className={cn(QUIET_LINK_CLASS, 'text-xs')} onClick={() => setExpanded((v) => !v)}>
      {expanded ? t('ai_less') : t('ai_more')}
    </button>
  ) : null

  if (pick && hideRevenuePick && picksRevenue(pick)) return null

  if (!pick) {
    return (
      <p className={line}>
        {mark}
        <span>
          {t('ai_none')}
          {why ? <span className="ml-1">{why}</span> : null}
        </span>
        {more}
      </p>
    )
  }

  // The same account in another reverse-charge box (ruta 21 against 22) is
  // not agreement: the line then offers the read's box. A seller in another
  // EU country fits ruta 20 as well as 21.
  const boxDiffers =
    pick.vat === 'reverse_charge' && !!pick.reverseChargeKind && !!currentBox && !readFitsBox(pick.reverseChargeKind, currentBox)
  const agrees = !!currentAccount && pick.account === currentAccount && !boxDiffers

  return (
    <p className={line}>
      {mark}
      {agrees ? (
        <span>
          {t('ai_agrees')}
          {why ? <span className="ml-1">{why}</span> : null}
        </span>
      ) : (
        <span>
          {t('ai_instead')} <span className="font-mono text-foreground">{pick.account}</span>
          <span className="text-foreground"> {pick.label}</span>
          {pick.vat === 'reverse_charge' ? (
            <span className="text-foreground">
              {' '}
              {t(pick.reverseChargeKind === 'non_eu_services' ? 'ai_reverse_charge_non_eu' : 'ai_reverse_charge')}
            </span>
          ) : null}
          {why ? <span className="ml-1">· {why}</span> : null}
        </span>
      )}
      {more}
      {!agrees && (
        <button
          type="button"
          className={cn(QUIET_LINK_CLASS, 'text-xs font-medium')}
          onClick={() => {
            takenRef.current = pick.account
            onTake(pick, { auto: false })
          }}
        >
          {t('ai_use')}
        </button>
      )}
    </p>
  )
}
