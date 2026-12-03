import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { readRuleDryRun } from '@/lib/rules/dry-run'

type Params = { params: Promise<{ id: string }> }

/**
 * GET /api/rules/[id]/dry-run
 * The rule run over the company's bank rows of the last 12 months
 * (lib/rules/dry-run.ts): how many it would have taken, how many of the
 * booked ones were booked on the rule's account, the newest that were not,
 * and how many still wait to be booked. Read only: nothing is booked or
 * changed.
 */
export const GET = withRouteContext<Params>(
  'rule.dry_run',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    const result = await readRuleDryRun(supabase, companyId, id)
    if (!result) {
      return errorResponseFromCode('NOT_FOUND', log, {
        requestId,
        messageSv: 'Regeln finns inte.',
        messageEn: 'The rule does not exist.',
      })
    }
    return NextResponse.json({ data: result })
  },
  { uuidParams: { id: 'NOT_FOUND' } },
)
