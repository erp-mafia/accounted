import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { agentMemoryRequiresApproval } from '@/lib/agent-context/save-fact'
import { writeCompanySettings } from '@/lib/company/settings-writer'
import { sessionFailureResponse } from '@/lib/operations/session'

const PatchSchema = z.object({ requires_approval: z.boolean() }).strict()

/**
 * GET / PATCH /api/settings/agent-memory: whether what agents learn about
 * the company waits for a person (company_settings.agent_memory_requires_approval).
 * When it does, gnubok_remember_fact writes the fact inactive and stages it
 * under Att göra › Att godkänna (lib/agent-context/save-fact.ts).
 *
 * Every member reads it; owners and admins change it. Browser-only
 * (session-route-parity: ui-only): an agent never decides how its own memory
 * is reviewed.
 */
export const GET = withRouteContext('settings.agent_memory.read', async (_request, { supabase, companyId }) => {
  return NextResponse.json({ data: { requires_approval: await agentMemoryRequiresApproval(supabase, companyId) } })
})

export const PATCH = withRouteContext(
  'settings.agent_memory.update',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, PatchSchema)
    if (!validation.success) return validation.response

    // The one write of company_settings a door makes (owner or admin at every
    // door, a write that matched no row answered as one).
    const saved = await writeCompanySettings(
      { supabase, companyId, userId: user.id, log },
      { agent_memory_requires_approval: validation.data.requires_approval },
    )
    if (!saved.ok) return sessionFailureResponse(saved, log, requestId)
    return NextResponse.json({ data: { requires_approval: saved.data.agent_memory_requires_approval === true } })
  },
  { requireAdmin: true },
)
