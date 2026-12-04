import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { creatorOf, resolveCreators } from '@/lib/attribution/person-names'
import { writeCompanySettings } from '@/lib/company/settings-writer'
import { sessionFailureResponse } from '@/lib/operations/session'
import { answerColumns, consentOf } from '@/lib/questions/consent'
import { assertCompanyQuestionsOn } from '@/lib/questions/rows'

const PatchSchema = z.object({ allowed: z.boolean() }).strict()

/**
 * PATCH /api/settings/agent-questions: the company's answer whether
 * Accounted's question agent may ask it about its books, in the app and on
 * WhatsApp (lib/questions/consent.ts), saved with who answered and when.
 *
 * Owners and admins answer, on Hem or under Datadelning och AI. A yes only
 * where the question list is switched on for the company (409
 * COMPANY_QUESTIONS_OFF otherwise); a no always. Browser-only
 * (session-route-parity: ui-only): a person answers, never an agent.
 */
export const PATCH = withRouteContext(
  'settings.agent_questions.update',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, PatchSchema)
    if (!validation.success) return validation.response
    const { allowed } = validation.data
    if (allowed) assertCompanyQuestionsOn(companyId)

    // The one write of company_settings a door makes (owner or admin at every
    // door, a write that matched no row answered as one).
    const saved = await writeCompanySettings(
      { supabase, companyId, userId: user.id, log },
      answerColumns(allowed, user.id, new Date()),
    )
    if (!saved.ok) return sessionFailureResponse(saved, log, requestId)

    const consent = consentOf(saved.data)
    // The person who answered is the one asking: their own profile row. Best-effort, a name never an e-mail.
    const decidedBy = creatorOf(await resolveCreators(supabase, [consent.decidedBy]), consent.decidedBy)
    return NextResponse.json({
      data: { allowed: consent.allowed, decided_at: consent.decidedAt, decided_by_name: decidedBy?.name ?? null },
    })
  },
  { requireAdmin: true },
)
