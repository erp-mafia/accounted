'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'

/**
 * A person's approval of payments to an account nobody confirmed
 * (approve_payment_orders_new_payee) is not approved from the assistant's
 * card. The card shows the staged preview, where an employee's account is
 * masked, and approving confirms the account. The person approves it in Att
 * göra, which shows the account in full to whoever may decide it, or with
 * BankID through the proposal's link.
 *
 * A card hydrated from the proposal knows its type; a live streamed card
 * knows only the tool that staged it, gnubok_request_payment_approval (or
 * its accounted_ alias), and derives its type from that name
 * (operationTypeFromToolName), which is not this type. Both are recognised.
 */
const APPROVED_ELSEWHERE: ReadonlySet<string> = new Set(['approve_payment_orders_new_payee', 'request_payment_approval'])

/** An MCP tool name's prefix: gnubok_ on the wire, accounted_ for the additive aliases. */
const TOOL_PREFIX = /^(gnubok|accounted)_/

/**
 * Whether the assistant's approval card offers its approve button for a
 * proposal, by its type or by the name of the tool that staged it.
 */
export function approvesInCard(typeOrToolName: string): boolean {
  return !APPROVED_ELSEWHERE.has(typeOrToolName.replace(TOOL_PREFIX, ''))
}

/** In place of the approve button: where the person approves the proposal instead. */
export function PersonApprovalElsewhere({ operationId }: { operationId: string }) {
  const t = useTranslations('pending')
  return (
    <p className="text-xs text-muted-foreground">
      {t('person_payment_approval_elsewhere')}{' '}
      <Link href={`/pending/${operationId}`} className="font-medium text-foreground hover:underline">
        {t('person_payment_approval_open')}
      </Link>
    </p>
  )
}
