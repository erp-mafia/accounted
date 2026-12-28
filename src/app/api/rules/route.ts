import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { isCompanyAdmin } from '@/lib/auth/require-write'
import { listRules } from '@/lib/rules/service'
import { autopilotVerdicts, readDecisionHeads } from '@/lib/rules/track-record'
import { canChooseOwn } from '@/lib/rules/way'
import { readDirectBookingSettings } from '@/lib/transactions/direct-booking-settings'

/**
 * GET /api/rules
 * Every rule (categorization template) of the active company, most used
 * first, with its ladder mode and counters, and the company's one-click
 * switch the page reads how each rule books under (lib/rules/way.ts). Feeds
 * the Regler page. autopilot_offered: the ids of the rules the caller can let
 * book on their own now (canChooseOwn). autopilot_box_unconfirmed: the ids of
 * the rules that wait for their reverse-charge box instead
 * (lib/rules/autopilot-gate.ts). Both are empty for one who is not an owner or
 * admin, for whom nothing more is read, and when it could not be read.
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
    const verdicts = autopilotVerdicts(heads, data)
    const autopilot_offered = data.filter((rule) => canChooseOwn(rule, direct_booking, verdicts.get(rule.id)?.earned === true)).map((rule) => rule.id)
    const autopilot_box_unconfirmed = [...verdicts].flatMap(([id, verdict]) => (!verdict.earned && verdict.reason === 'box_unconfirmed' ? [id] : []))
    return NextResponse.json({ data, direct_booking, autopilot_offered, autopilot_box_unconfirmed })
  } catch (error) {
    return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
  }
})
