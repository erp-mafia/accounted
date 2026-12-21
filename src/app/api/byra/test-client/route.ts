import { NextResponse } from 'next/server'
import { managesByra } from '@/lib/byra/access-model'
import { byraRoute, type ByraRouteContext, type StaticParams } from '@/lib/byra/route'
import { loadTestClient, removeTestClient } from '@/lib/byra/test-client'
import { createTestClient } from '@/lib/byra/test-client-create'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createServiceClient } from '@/lib/supabase/server'

// The seed writes a year of made-up books; the demo's own seed route has the same room.
export const maxDuration = 300

function notAManager(ctx: ByraRouteContext): Response | null {
  if (managesByra(ctx.role)) return null
  return errorResponseFromCode('FORBIDDEN', ctx.log, {
    requestId: ctx.requestId,
    messageSv: 'Testklienten skapas och tas bort av byråns ägare och administratörer.',
    messageEn: "The test client is made and removed by the firm's owners and admins.",
  })
}

/**
 * POST /api/byra/test-client: the byrå's test client (lib/byra/test-client.ts),
 * a client whose books are made up and from which nothing leaves. Answers the
 * live one (200), or makes it and seeds its books (201). For the byrå team's
 * owners and admins.
 */
export const POST = byraRoute<StaticParams>('byra.test_client.create', async (_request, ctx) => {
  const refused = notAManager(ctx)
  if (refused) return refused
  const { client, created } = await createTestClient({
    service: createServiceClient(),
    session: ctx.supabase,
    teamId: ctx.teamId,
    userId: ctx.user.id,
    log: ctx.log,
  })
  return NextResponse.json({ data: { company_id: client.companyId, name: client.name, created } }, { status: created ? 201 : 200 })
})

/**
 * DELETE /api/byra/test-client: archives the byrå's test client. It leaves
 * every list, and a key that reached only it reaches nothing. 404 when the
 * byrå has none. For the byrå team's owners and admins.
 */
export const DELETE = byraRoute<StaticParams>('byra.test_client.remove', async (_request, ctx) => {
  const refused = notAManager(ctx)
  if (refused) return refused
  const service = createServiceClient()
  const client = await loadTestClient(service, ctx.teamId)
  if (!client || !(await removeTestClient(service, ctx.teamId, ctx.user.id, client.companyId))) {
    return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  }
  return NextResponse.json({ data: { company_id: client.companyId, removed: true } })
})
