import 'server-only'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserConfigured, bankBrowserOriginAllowed, bankBrowserRequest } from './client'
import { bankSessionOrganizationNumber } from './start-checks'
import type { FetchBank } from '@/lib/cash-accounts/fetch-banks'

/**
 * The HTTP contract of every bank the private browser worker serves, built per bank:
 *   /api/import/<bank>                  GET availability, POST start
 *   /api/import/<bank>/<id>             GET status, DELETE close
 *   /api/import/<bank>/<id>/<resource>  GET screen|file, POST action
 * A bank's route files only call these with its id (lib/cash-accounts/fetch-banks.ts).
 */

type IdParams = { params: Promise<{ id: string }> }
type ResourceParams = { params: Promise<{ id: string; resource: string }> }

const SESSION_ID = z.uuid()

/** GET availability, POST start a login against the active company's organization number. */
export function fetchBankStartRoutes(bank: FetchBank) {
  const GET = withRouteContext(`${bank}.available`, async () =>
    Response.json({ enabled: bankBrowserConfigured() }, { headers: { 'Cache-Control': 'no-store' } }), { requireWrite: true })

  const POST = withRouteContext(`${bank}.start`, async (request, ctx) => {
    if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
    // Sandbox companies refused, the number read and checked as everywhere else (start-checks.ts).
    const organizationNumber = await bankSessionOrganizationNumber(ctx.supabase, ctx.companyId)
    if (organizationNumber instanceof Response) return organizationNumber
    return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', { organizationNumber, bank })
  }, { requireWrite: true })

  return { GET, POST }
}

/** GET status, DELETE close: sessions are owner-scoped and bank-agnostic in the worker. */
export function fetchSessionRoutes(bank: FetchBank) {
  const GET = withRouteContext<IdParams>(`${bank}.status`, async (_request, ctx, { params }) => {
    const { id } = await params
    if (!SESSION_ID.safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
    return bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}`)
  }, { requireWrite: true })

  const DELETE = withRouteContext<IdParams>(`${bank}.cancel`, async (request, ctx, { params }) => {
    const { id } = await params
    if (!SESSION_ID.safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
    if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
    return bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}`, 'DELETE')
  }, { requireWrite: true })

  return { GET, DELETE }
}

const ACTION = z.discriminatedUnion('type', [
  z.object({ type: z.literal('navigate'), id: z.string().regex(/^[a-f0-9]{24}$/) }).strict(),
  z.object({ type: z.literal('export') }).strict(),
  // BankID on the user's own device; a bank without it refuses in the worker.
  z.object({ type: z.literal('same_device') }).strict(),
])

/** GET screen|file, POST action. */
export function fetchResourceRoutes(bank: FetchBank) {
  const GET = withRouteContext<ResourceParams>(`${bank}.resource`, async (_request, ctx, { params }) => {
    const { id, resource } = await params
    if (!SESSION_ID.safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
    if (resource !== 'screen' && resource !== 'file') return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
    return bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/${resource}`)
  }, { requireWrite: true })

  const POST = withRouteContext<ResourceParams>(`${bank}.action`, async (request, ctx, { params }) => {
    const { id, resource } = await params
    if (!SESSION_ID.safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
    if (resource !== 'action') return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
    if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
    const input = ACTION.safeParse(await request.json().catch(() => null))
    if (!input.success) return Response.json({ error: 'INVALID_ACTION' }, { status: 400 })
    return bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/action`, 'POST', input.data)
  }, { requireWrite: true })

  return { GET, POST }
}
