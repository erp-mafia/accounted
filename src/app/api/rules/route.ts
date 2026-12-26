import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { isCompanyAdmin } from '@/lib/auth/require-write'
import { offersAutopilot } from '@/lib/rules/model'
import { listRules } from '@/lib/rules/service'
import { earnedRuleIds, readDecisionHeads } from '@/lib/rules/track-record'
import { readDirectBookingSettings } from '@/lib/transactions/direct-booking-settings'

/**
 * GET /api/rules
 * Every rule (categorization template) of the active company, most used
 * first, with its ladder mode and counters, and the company's one-click
 * switch the page reads each rule's Ett klick under (ruleOneClick). Feeds
 * the Regler page. autopilot_offered: the ids of the rules the caller can let
 * book on their own now (offersAutopilot); empty for one who is not an owner
 * or admin, for whom nothing more is read, and when it could not be read.
 */
export const GET = withRouteContext('rule.list', async (_request, { supabase, companyId, log }) => {
  try {
    const [data, direct_booking, heads] = await Promise.all([
      listRules(supabase, companyId),
      readDirectBookingSettings(supabase, companyId),
      isCompanyAdmin(supabase, companyId)
        .then((admin) => (admin ? readDecisionHeads(supabase, companyId) : []))
        .catch((error: unknown) => {
          log.warn('rules ready for autopilot unread', { error: error instanceof Error ? error.message : String(error) })
          return []
        }),
    ])
    const earned = new Set(earnedRuleIds(heads, data))
    const autopilot_offered = data.filter((rule) => offersAutopilot(rule, direct_booking, earned.has(rule.id))).map((rule) => rule.id)
    return NextResponse.json({ data, direct_booking, autopilot_offered })
  } catch (error) {
    return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
  }
})
