import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { CreateDeadlineSchema } from '@/lib/api/schemas'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { createDeadline } from '@/lib/deadlines/creation'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * GET /api/deadlines
 * List deadlines for the authenticated user
 * Query params:
 *   - status: 'all' | 'pending' | 'completed' (default: 'all')
 *   - type: DeadlineType (optional)
 *   - from: ISO date string (optional)
 *   - to: ISO date string (optional)
 */
export const GET = withRouteContext('deadline.list', async (request, ctx) => {
  const { supabase, companyId } = ctx

  // Parse query params
  const { searchParams } = new URL(request.url)
  const status = searchParams.get('status') || 'all'
  const type = searchParams.get('type')
  const from = searchParams.get('from')
  const to = searchParams.get('to')

  // Build query. Dismissed system deadlines are an explicit opt-out and
  // never listed.
  let query = supabase
    .from('deadlines')
    .select('*, customer:customers(id, name)')
    .eq('company_id', companyId)
    .is('dismissed_at', null)

  // Apply filters
  if (status === 'pending') {
    query = query.eq('is_completed', false)
  } else if (status === 'completed') {
    query = query.eq('is_completed', true)
  }

  if (type) {
    query = query.eq('deadline_type', type)
  }

  if (from) {
    query = query.gte('due_date', from)
  }

  if (to) {
    query = query.lte('due_date', to)
  }

  const { data, error } = await query.order('due_date', { ascending: true })

  if (error) {
    return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
  }

  return NextResponse.json({ data })
})

/**
 * POST /api/deadlines
 * Ny deadline: a deadline added by hand. The rule is lib/deadlines/creation.ts,
 * shared with gnubok_create_deadline.
 */
export const POST = withRouteContext(
  'deadline.create',
  async (request, ctx) => {
  const { supabase, companyId, user, log, requestId } = ctx

  const validation = await validateBody(request, CreateDeadlineSchema)
  if (!validation.success) return validation.response
  const body = validation.data

  const outcome = await createDeadline({ supabase, companyId, userId: user.id }, body, { dryRun: false })
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })

  return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
