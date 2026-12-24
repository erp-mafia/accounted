import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { UUID_RE } from '@/lib/invariants/uuid'
import { deleteRule, getRule, listRuleMatches, readPausedReason, updateRule } from '@/lib/rules/service'
import { PAUSED_REASON_MAX, USER_SETTABLE_MODES } from '@/lib/rules/model'
import { readRuleTrackRecord, type RuleTrackRecord } from '@/lib/rules/track-record'
import { readDirectBookingSettings } from '@/lib/transactions/direct-booking-settings'

type Params = { params: Promise<{ id: string }> }

/**
 * GET /api/rules/[id]
 * One rule with this year's matches (booked transactions whose bank text
 * matches the counterparty or an alias), the company's one-click switch, and
 * the rule's track record from the decision receipts (null when it could not
 * be read: the page shows the rule without it). A paused rule carries why it
 * was paused (rule.paused_reason; null when none was given or it could not
 * be read).
 */
export const GET = withRouteContext<Params>('rule.get', async (_request, { supabase, companyId, log }, { params }) => {
  const { id } = await params
  if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Ogiltigt id' }, { status: 400 })
  try {
    const rule = await getRule(supabase, companyId, id)
    if (!rule) return NextResponse.json({ error: 'Regeln finns inte' }, { status: 404 })
    const [matches, direct_booking, track_record, paused_reason] = await Promise.all([
      listRuleMatches(supabase, companyId, rule),
      readDirectBookingSettings(supabase, companyId),
      readRuleTrackRecord(supabase, companyId, id).catch((error: unknown): RuleTrackRecord | null => {
        log.warn('rule track record read failed', { error: error instanceof Error ? error.message : String(error) })
        return null
      }),
      rule.mode === 'paused'
        ? readPausedReason(supabase, companyId, id).catch((error: unknown): string | null => {
            log.warn('rule paused reason read failed', { error: error instanceof Error ? error.message : String(error) })
            return null
          })
        : null,
    ])
    return NextResponse.json({ data: { rule: { ...rule, paused_reason }, matches, direct_booking, track_record } })
  } catch (error) {
    return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
  }
})

// 'auto' is on the ladder but not settable yet: the autopilot tier (rule-driven
// auto-commit under the autonomy envelope) ships separately. Until then a rule
// only moves between propose and paused.
const PatchSchema = z
  .object({
    mode: z.enum(['propose', 'paused', 'auto', 'proposed']).optional(),
    // Why the rule is paused: sent with mode 'paused' and only then, shown
    // on the rule's page. The table clears it when the rule is resumed.
    paused_reason: z
      .string()
      .trim()
      .min(1, 'Skriv varför regeln pausas.')
      .max(PAUSED_REASON_MAX, `Skälet får vara högst ${PAUSED_REASON_MAX} tecken.`)
      .optional(),
    // accounted#130: the rule asks for a review on every booking, so its
    // suggestion never books with one click. Audited by the table's trigger.
    always_review: z.boolean().optional(),
  })
  .strict()
  .refine((body) => body.mode !== undefined || body.always_review !== undefined, {
    message: 'Ange mode eller always_review',
  })
  .refine((body) => body.mode !== 'paused' || body.paused_reason !== undefined, {
    message: 'Skriv varför regeln pausas.',
    path: ['paused_reason'],
  })
  .refine((body) => body.paused_reason === undefined || body.mode === 'paused', {
    message: 'Ett skäl skickas bara när regeln pausas.',
    path: ['paused_reason'],
  })

/**
 * PATCH /api/rules/[id]
 * Move a rule on the ladder, or set whether it always asks for a review.
 * Body: { mode?: 'propose' | 'paused', paused_reason?: string,
 * always_review?: boolean }, mode or always_review at least. Pausing takes
 * why, 1 to 200 characters.
 */
export const PATCH = withRouteContext<Params>(
  'rule.update',
  async (request, { supabase, companyId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Ogiltigt id' }, { status: 400 })
    const parsed = await validateBody(request, PatchSchema)
    if (!parsed.success) return parsed.response
    if (parsed.data.mode !== undefined && !USER_SETTABLE_MODES.includes(parsed.data.mode)) {
      return NextResponse.json(
        { error: 'Läget "bokför själv" kommer med autopiloten. Just nu kan en regel föreslå eller vara pausad.' },
        { status: 400 },
      )
    }
    try {
      const rule = await updateRule(supabase, companyId, id, parsed.data)
      if (!rule) return NextResponse.json({ error: 'Regeln finns inte' }, { status: 404 })
      return NextResponse.json({ data: rule })
    } catch (error) {
      return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
    }
  },
  { requireWrite: true },
)

/**
 * DELETE /api/rules/[id]
 * Delete a rule for good, active or paused. Nothing booked changes; the
 * deleted rule stays in the behandlingshistorik.
 */
export const DELETE = withRouteContext<Params>(
  'rule.delete',
  async (_request, { supabase, companyId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Ogiltigt id' }, { status: 400 })
    try {
      const deleted = await deleteRule(supabase, companyId, id)
      if (!deleted) return NextResponse.json({ error: 'Regeln finns inte' }, { status: 404 })
      return NextResponse.json({ data: { id } })
    } catch (error) {
      return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
    }
  },
  { requireWrite: true },
)
