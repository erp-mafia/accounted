import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { agentMemoryRequiresApproval } from '@/lib/agent-context/save-fact'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'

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
  async (request, { supabase, companyId }) => {
    const validation = await validateBody(request, PatchSchema)
    if (!validation.success) return validation.response
    const { requires_approval } = validation.data

    const { data, error } = await supabase
      .from('company_settings')
      .update({ agent_memory_requires_approval: requires_approval })
      .eq('company_id', companyId)
      .select('agent_memory_requires_approval')
      .maybeSingle()
    if (error) return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
    if (!data) return NextResponse.json({ error: 'Företagets inställningar hittades inte.' }, { status: 404 })
    return NextResponse.json({ data: { requires_approval: (data as { agent_memory_requires_approval: boolean }).agent_memory_requires_approval } })
  },
  { requireAdmin: true },
)
