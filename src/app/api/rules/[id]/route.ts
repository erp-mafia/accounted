import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { UUID_RE } from '@/lib/invariants/uuid'
import { deleteRule, getRule, listRuleMatches, readPausedReason, updateRule } from '@/lib/rules/service'
import { APP_SETTABLE_MODES, autopilotHindrance, PAUSED_REASON_MAX } from '@/lib/rules/model'
import { readRuleRecentDecisions, readRuleTrackRecord, readRuleVersion, type RuleTrackRecord } from '@/lib/rules/track-record'
import { amountLimitOf, AUTOPILOT_AMOUNT_LIMITS, ruleEarnsAutopilot, type AutopilotEarned } from '@/lib/rules/autopilot-gate'
import { companyAdminRequiredResponse, isCompanyAdmin } from '@/lib/auth/require-write'
import { readDirectBookingSettings } from '@/lib/transactions/direct-booking-settings'

type Params = { params: Promise<{ id: string }> }

/**
 * GET /api/rules/[id]
 * One rule with this year's matches (booked transactions whose bank text
 * matches the counterparty or an alias), the company's one-click switch, and
 * the rule's track record from the decision receipts (null when it could not
 * be read: the page shows the rule without it). A paused rule carries why it
 * was paused (rule.paused_reason; null when none was given or it could not
 * be read). autopilot: whether the rule has earned booking on its own
 * (lib/rules/autopilot-gate.ts), null when its decisions could not be read.
 * can_manage: whether the caller is an owner or admin, who may let it.
 */
export const GET = withRouteContext<Params>('rule.get', async (_request, { supabase, companyId, log }, { params }) => {
  const { id } = await params
  if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Ogiltigt id' }, { status: 400 })
  try {
    const rule = await getRule(supabase, companyId, id)
    if (!rule) return NextResponse.json({ error: 'Regeln finns inte' }, { status: 404 })
    const [matches, direct_booking, track_record, paused_reason, decisions, can_manage] = await Promise.all([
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
      readRuleRecentDecisions(supabase, companyId, id).catch((error: unknown) => {
        log.warn('rule decisions read failed', { error: error instanceof Error ? error.message : String(error) })
        return null
      }),
      isCompanyAdmin(supabase, companyId).catch((error: unknown) => {
        log.warn('rule admin read failed', { error: error instanceof Error ? error.message : String(error) })
        return false
      }),
    ])
    const autopilot: AutopilotEarned | null = decisions ? ruleEarnsAutopilot(decisions, track_record?.version ?? null) : null
    return NextResponse.json({ data: { rule: { ...rule, paused_reason }, matches, direct_booking, track_record, autopilot, can_manage } })
  } catch (error) {
    return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
  }
})

// 'auto' (the rule books matching bank lines on its own, lib/rules/autopilot.ts)
// is set here only, by an owner or admin, from propose, while the rule has
// earned it; an agent's operation stops at propose and paused. The database
// holds the owner-or-admin half too (categorization_templates_auto_mode_guard,
// migration 20261226182800), for a member writing through the Data API.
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
    // How far from its earlier amounts the rule may book on its own, in
    // percent; 0 is the same amount as the last time (autopilot-gate.ts).
    auto_amount_limit: z.literal(AUTOPILOT_AMOUNT_LIMITS).optional(),
  })
  .strict()
  .refine((body) => body.mode !== undefined || body.always_review !== undefined || body.auto_amount_limit !== undefined, {
    message: 'Ange mode, always_review eller auto_amount_limit',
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
 * Move a rule on the ladder, or set whether it always asks for a review or
 * how far from its earlier amounts it may book on its own.
 * Body: { mode?: 'propose' | 'paused' | 'auto', paused_reason?: string,
 * always_review?: boolean, auto_amount_limit?: 0 | 10 | 25 }, one of mode,
 * always_review and auto_amount_limit at least. Pausing takes why, 1 to 200
 * characters. A wider limit on a rule that books on its own takes an owner or
 * admin (403), as letting it does; a narrower one does not. 'auto' takes an owner or admin (403), a rule
 * that proposes today (409 RULE_AUTOPILOT_NOT_FROM_MODE), that is not
 * reviewed on every hit (409 RULE_AUTOPILOT_ALWAYS_REVIEWED, with why) and
 * that has earned it (409 RULE_AUTOPILOT_NOT_EARNED, with the gate's verdict).
 */
export const PATCH = withRouteContext<Params>(
  'rule.update',
  async (request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Ogiltigt id' }, { status: 400 })
    const parsed = await validateBody(request, PatchSchema)
    if (!parsed.success) return parsed.response
    if (parsed.data.mode !== undefined && !APP_SETTABLE_MODES.includes(parsed.data.mode)) {
      return NextResponse.json({ error: 'En regel kan föreslå, bokföra själv eller vara pausad.' }, { status: 400 })
    }
    try {
      if (parsed.data.mode === 'auto') {
        if (!(await isCompanyAdmin(supabase, companyId))) return companyAdminRequiredResponse(log, requestId)
        const current = await getRule(supabase, companyId, id)
        if (!current) return NextResponse.json({ error: 'Regeln finns inte' }, { status: 404 })
        if (current.mode !== 'propose' && current.mode !== 'auto') {
          return NextResponse.json(
            { error: 'Regeln behöver föreslå innan den kan bokföra själv.', code: 'RULE_AUTOPILOT_NOT_FROM_MODE' },
            { status: 409 },
          )
        }
        const [decisions, version, directBooking] = await Promise.all([
          readRuleRecentDecisions(supabase, companyId, id),
          readRuleVersion(supabase, companyId, id),
          readDirectBookingSettings(supabase, companyId),
        ])
        // always_review sent along is what the rule will have: false lifts it with the same press.
        const hindrance = autopilotHindrance({ ...current, always_review: parsed.data.always_review ?? current.always_review }, directBooking)
        if (hindrance) {
          return NextResponse.json(
            {
              error: 'Regeln granskas vid varje träff och kan därför inte bokföra själv.',
              code: 'RULE_AUTOPILOT_ALWAYS_REVIEWED',
              details: { reason: hindrance },
            },
            { status: 409 },
          )
        }
        const verdict = ruleEarnsAutopilot(decisions, version)
        if (!verdict.earned) {
          return NextResponse.json(
            {
              error:
                verdict.reason === 'box_unconfirmed'
                  ? 'Rutan för omvänd moms är inte säker, så regeln kan inte bokföra själv.'
                  : 'Regeln har inte bokförts rätt tillräckligt många gånger i rad för att bokföra själv.',
              code: 'RULE_AUTOPILOT_NOT_EARNED',
              details: verdict,
            },
            { status: 409 },
          )
        }
      }
      const limit = parsed.data.auto_amount_limit
      if (limit !== undefined && parsed.data.mode === undefined) {
        const current = await getRule(supabase, companyId, id)
        if (!current) return NextResponse.json({ error: 'Regeln finns inte' }, { status: 404 })
        if (current.mode === 'auto' && limit > amountLimitOf(current) && !(await isCompanyAdmin(supabase, companyId))) {
          return companyAdminRequiredResponse(log, requestId)
        }
      }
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
