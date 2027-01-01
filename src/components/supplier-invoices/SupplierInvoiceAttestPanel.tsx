'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowUturnLeftIcon, XCircleIcon } from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { RowFailure } from '@/components/ui/row-failure'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { AttestPerson, SupplierInvoiceAttestState } from '@/lib/supplier-invoices/attest-service'
import { attestPersonName } from './attest/use-supplier-invoice-attest'
import { useAttestUndo } from './attest/use-attest-undo'

/**
 * The invoice page's attest section: who attested, who is left, the latest
 * rejection with its comment, whether the account changed since the yes,
 * every decision, and Avvisa for the people the company's attest policy lets
 * decide (Attestera stays in the page header, shown only to them; both open
 * the shared attest view), or Ångra on the person's own yes while the invoice
 * is unpaid. Rendered when the policy governs the invoice or a decision
 * exists; otherwise the page's own Attestera button is the whole story, as
 * before the policy.
 */
export function SupplierInvoiceAttestPanel({
  state,
  onReject,
  onUndone,
}: {
  state: SupplierInvoiceAttestState
  /** Opens the attest view on its reasons to say no (AttestDialog). */
  onReject: () => void
  /** The person's yes was taken back. */
  onUndone: () => void
}) {
  const t = useTranslations('supplier_invoice_attest')
  const tView = useTranslations('attest_view')
  const locale = useLocale()
  const { undo } = useAttestUndo(onUndone)
  const [undoing, setUndoing] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const listLocale = locale === 'en' ? 'en-US' : 'sv-SE'

  if (!state.required && state.attestations.length === 0) return null

  const someone = t('someone')
  // A substitute is named with whom they stand in for.
  const personLabel = (p: SupplierInvoiceAttestState['remaining'][number]) =>
    p.stands_in_for ? t('stands_in', { name: attestPersonName(p, someone), for: attestPersonName(p.stands_in_for, someone) }) : attestPersonName(p, someone)
  const remainingNames = state.remaining.map(personLabel).join(', ')
  // "Anna Ek eller Bo Lind": one of them is what is missing.
  const disjunction = new Intl.ListFormat(listLocale, { style: 'long', type: 'disjunction' })
  const eitherNames = disjunction.format(state.remaining.map(personLabel))
  const preGroups = state.pre_attest ?? []
  const either = (people: AttestPerson[]) => disjunction.format(people.map((p) => attestPersonName(p, someone)))
  const groupLabel = (g: (typeof preGroups)[number]) =>
    g.project ? t('pre_group_project', { project: g.project_name ? `${g.project} ${g.project_name}` : g.project }) : t('pre_group_default')
  const actsForName = state.acts_for ? attestPersonName(state.acts_for, someone) : null
  // Levels are on: two attesters from an amount, or someone left has a limit.
  const levels = state.policy.two_step_from_sek !== null || state.remaining.some((p) => p.limit_sek !== null)
  const coveringAmount = levels && state.needs_covering && state.amount_sek !== null ? formatCurrency(state.amount_sek) : null

  /** Who is still needed under the policy, with the limit that is missing when that is what is left. */
  function waitingStatus(): string {
    if (state.policy.mode === 'all') return t('status_waiting_all', { names: remainingNames })
    if (state.steps === 2 && state.approved.length === 0) {
      return coveringAmount
        ? t('status_two_step_none_covering', { amount: coveringAmount, names: remainingNames })
        : t('status_two_step_none', { names: remainingNames })
    }
    if (state.steps === 2) {
      return coveringAmount
        ? t('status_two_step_one_covering', { amount: coveringAmount, names: eitherNames })
        : t('status_two_step_one', { names: eitherNames })
    }
    return coveringAmount
      ? t('status_waiting_covering', { amount: coveringAmount, names: eitherNames })
      : t('status_waiting_any', { names: remainingNames })
  }

  const status = state.satisfied
    ? state.approved_by
      ? t('status_attested_by', { name: attestPersonName(state.approved_by, someone), date: state.approved_at ? formatDate(state.approved_at) : '' })
      : t('status_attested', { date: state.approved_at ? formatDate(state.approved_at) : '' })
    : state.blocked
      ? null
      : state.required
        ? waitingStatus()
        : t('status_not_required')

  const sourceLabel = (source: SupplierInvoiceAttestState['attestations'][number]['source']) => t(`source_${source}`)
  // Attestera stays the page header's one primary action; Avvisa lives here,
  // beside who is left, while attest is pending.
  // The service says who may: an attester the policy names, a viewer too.
  // One an attester already said no to waits to be corrected, not for another no.
  const showReject = state.required && state.viewer.may_reject && !state.latest_rejection?.stands
  const change = state.account_change

  async function takeBack() {
    setUndoing(true)
    setFailure(await undo('approved', [state.supplier_invoice_id]))
    setUndoing(false)
  }

  return (
    <DetailSection
      kicker={t('kicker')}
      aside={
        showReject ? (
          <Button variant="outline" onClick={onReject}>
            <XCircleIcon className="h-4 w-4" />
            {t('reject')}
          </Button>
        ) : state.viewer.may_withdraw ? (
          <Button variant="outline" onClick={() => void takeBack()} loading={undoing}>
            <ArrowUturnLeftIcon className="h-4 w-4" />
            {tView('undo')}
          </Button>
        ) : null
      }
    >
      <div className="space-y-3 text-[13px]">
        <RowFailure>{failure}</RowFailure>
        {state.stage && !state.satisfied ? (
          <p className="text-xs text-muted-foreground">{t(state.stage === 'pre' ? 'stage_pre' : 'stage_final')}</p>
        ) : null}
        {preGroups.length > 0 && !state.satisfied ? (
          <ul className="space-y-1" data-ph-mask="">
            {preGroups.map((g, i) => (
              <li key={g.project ?? `default-${i}`} className={g.done ? 'text-muted-foreground' : undefined}>
                {g.done
                  ? t('pre_group_done', { label: groupLabel(g), name: attestPersonName(g.approved_by, someone) })
                  : g.attesters.length === 0
                    ? t('pre_group_blocked', { label: groupLabel(g) })
                    : t('pre_group_waiting', { label: groupLabel(g), names: either(g.attesters) })}
              </li>
            ))}
          </ul>
        ) : null}
        {state.blocked ? <AttnLine>{t('blocked')}</AttnLine> : status && state.stage !== 'pre' ? <p data-ph-mask="">{status}</p> : null}
        {!state.satisfied && actsForName && state.viewer.may_approve ? (
          <p className="text-xs text-muted-foreground" data-ph-mask="">{t('acts_for', { name: actsForName })}</p>
        ) : null}
        {!state.satisfied && state.viewer.reason === 'other_step' && (
          <p className="text-xs text-muted-foreground">{t('reason_other_step')}</p>
        )}
        {!state.satisfied && state.viewer.reason === 'registrant' && (
          <p className="text-xs text-muted-foreground">{t('reason_registrant')}</p>
        )}
        {!state.satisfied && state.viewer.reason === 'already_given' && (
          <p className="text-xs text-muted-foreground">{t('reason_already_given')}</p>
        )}
        {!state.satisfied && (state.viewer.reason === 'limit' || state.viewer.reason === 'key_limit') && (
          <p className="text-xs text-muted-foreground">{t(state.viewer.reason === 'limit' ? 'reason_limit' : 'reason_key_limit')}</p>
        )}
        {state.latest_rejection && !state.satisfied && (
          <p className="text-xs text-muted-foreground" data-ph-mask="">
            {state.latest_rejection.comment
              ? t('rejected_by_with_comment', {
                  name: attestPersonName(state.latest_rejection.user, someone),
                  date: formatDate(state.latest_rejection.decided_at),
                  comment: state.latest_rejection.comment,
                })
              : t('rejected_by', { name: attestPersonName(state.latest_rejection.user, someone), date: formatDate(state.latest_rejection.decided_at) })}
          </p>
        )}
        {change && (
          <p className="text-attn" data-ph-mask="">
            {[
              t('account_changed', { from: change.from.join(', '), to: change.to.join(', ') }),
              change.by && attestPersonName(change.by, someone),
              change.at && formatDate(change.at),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        )}
        {state.attestations.length > 0 && (
          <ul className="stagger-enter" data-ph-mask="">
            {state.attestations.map((a) => (
              <li key={a.attestation_id} className="flex items-baseline justify-between gap-4 border-b-hairline py-2">
                <span className="min-w-0 truncate">
                  {t(`decision_${a.decision}`, {
                    name: a.on_behalf_of ? t('trail_on_behalf', { name: attestPersonName(a.user, someone), for: attestPersonName(a.on_behalf_of, someone) }) : attestPersonName(a.user, someone),
                  })}
                  {a.comment ? <span className="text-muted-foreground">{` · ${a.comment}`}</span> : null}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {formatDate(a.withdrawn_at ?? a.decided_at)} · {sourceLabel(a.source)}
                  {a.decision === 'approved' && a.stage === 'pre' ? ` · ${t('trail_stage_pre')}` : null}
                  {a.decision === 'approved' && a.stage !== 'pre' && a.step !== null && a.step !== undefined && state.steps === 2 && preGroups.length === 0
                    ? ` · ${t('trail_step', { step: a.step, steps: state.steps })}`
                    : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </DetailSection>
  )
}
