import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import {
  AccountKeySchema,
  reconciliationLinksBodyFields,
  reconciliationLinksBodyRefinement,
} from '@/lib/reconciliation/schemas'
import { matchPairs } from '@/lib/reconciliation/actions'

// One bank row linked to MAX_BANK_ROW_VOUCHER_LINKS verifikat
// (lib/reconciliation/limits.ts) sends its events after the links are written:
// longer than the platform's 60 s default on a slow minute, and a request cut
// off there leaves a finished link half announced.
export const maxDuration = 300

const ReconciliationLinksBodySchema = z
  .object({
    ...reconciliationLinksBodyFields,
    dry_run: z.boolean().optional(),
    // The page's "Koppla N föreslagna" floor for sum-matched sets (crm#1668);
    // dashboard only, v1 and MCP keep confidence_threshold alone.
    set_confidence_threshold: z.number().min(0).max(1).optional(),
  })
  .refine(...reconciliationLinksBodyRefinement)

/**
 * POST /api/reconciliation/accounts/{accountKey}/links
 *
 * The page's "Koppla" and "Koppla N föreslagna": link outside rows to existing
 * verifikat (N:1; bank rows both ways against their net, together), one bank transaction to several verifikat (1:N, with
 * optional allocations), or, with no outside row, verifikat on a bank account
 * that take each other out. A human clicked, so this applies directly (dry_run:
 * true for the preview). Same service function as v1 and the MCP commit
 * executor.
 */
export const POST = withRouteContext<{ params: Promise<{ accountKey: string }> }>(
  'reconciliation.accounts.links.create',
  async (request, { supabase, user, companyId }, { params }) => {
    const { accountKey } = await params
    if (!AccountKeySchema.safeParse(accountKey).success) {
      return NextResponse.json({ error: 'Okänt konto' }, { status: 404 })
    }
    const validation = await validateBody(request, ReconciliationLinksBodySchema)
    if (!validation.success) return validation.response
    const { dry_run, ...input } = validation.data

    const result = await matchPairs(supabase, companyId, user.id, accountKey, input, {
      dryRun: dry_run === true,
    })
    if (!result) {
      return NextResponse.json({ error: 'Okänt konto för det här företaget' }, { status: 404 })
    }
    return NextResponse.json({ data: result })
  },
  { requireWrite: true },
)
