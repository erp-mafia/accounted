'use client'

import Link from 'next/link'
import { useState } from 'react'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { ATTN_ACTION_CLASS, AttnLine } from '@/components/ui/attn-line'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { persistUiState } from '@/lib/ui-state/client'
import type { EntitlementState } from '@/lib/entitlements/has-capability'

/**
 * Once the trial (or a cancelled subscription) has lapsed: one quiet line
 * over the page with the way to Abonnemang, never a dialog in front of the
 * app. Phrased as a question, never as a verdict (product decision
 * 2026-09-10, issue #2494): nothing is taken away from the books, so the
 * line must not read as a deadline, a pause or a bill. Shown until this
 * person answers it for this company: "Se abonnemang" and "Fortsätt utan"
 * both store the answer in user_preferences.ui_state
 * (trial_expired_ack[companyId]), read server-side by the dashboard layout
 * so an answered line never flashes. Afterwards the persistent
 * SubscriptionTouchpoint in the chrome carries the way there. The layout
 * gates sandbox and anonymous users (no billing); the line is not shown on
 * the settings pages, where Abonnemang is.
 */
export function TrialEndedLine({
  state,
  companyId,
  initialAcknowledged,
}: {
  state: EntitlementState
  companyId: string
  initialAcknowledged: boolean
}) {
  const t = useTranslations('trial_expired_dialog')
  const pathname = usePathname()
  const [answered, setAnswered] = useState(initialAcknowledged)

  const lapsed = state === 'trial_expired' || state === 'lapsed_subscription'
  if (!lapsed || answered || pathname.startsWith('/settings')) return null

  const acknowledge = () => {
    setAnswered(true)
    persistUiState({ trial_expired_ack: { [companyId]: new Date().toISOString() } })
  }

  return (
    <AttnLine
      tone="info"
      className="mb-4"
      trailing={
        <span className="print:hidden">
          {' '}
          <Link href="/settings/billing" onClick={acknowledge} className={ATTN_ACTION_CLASS}>
            {t('cta_primary')}
          </Link>
          {' · '}
          <button type="button" onClick={acknowledge} className={QUIET_LINK_CLASS}>
            {t('cta_secondary')}
          </button>
        </span>
      }
    >
      {t(state === 'lapsed_subscription' ? 'line_lapsed' : 'line')}
    </AttnLine>
  )
}
