import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { AccountKeySchema } from '@/lib/reconciliation/schemas'
import { listSignoffs } from '@/lib/reconciliation/signoff-store'
import { ReconciliationSignoffError, signOffAccount } from '@/lib/reconciliation/signoff'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { ISO_DATE_RE } from '@/lib/invariants'

const SignoffBodySchema = z.object({
  through_date: z.string().regex(ISO_DATE_RE),
  note: z.string().max(2000).nullable().optional(),
  force: z.boolean().optional(),
  /** Manual accounts without a system specification, and bank accounts without a bank connection: the balance per the signer's underlag (the statement), ledger sign. */
  external_balance: z.number().finite().nullable().optional(),
  dry_run: z.boolean().optional(),
})

/**
 * GET /api/reconciliation/accounts/{accountKey}/signoff
 *
 * Sign-off history for one account, newest first (?include_reopened=1 to
 * see reopened ones too, ?limit).
 */
export const GET = withRouteContext<{ params: Promise<{ accountKey: string }> }>(
  'reconciliation.accounts.signoff.list',
  async (request, { supabase, companyId }, { params }) => {
    const { accountKey } = await params
    if (!AccountKeySchema.safeParse(accountKey).success) {
      return NextResponse.json({ error: 'Okänt konto' }, { status: 404 })
    }
    const { searchParams } = new URL(request.url)
    const limit = Math.min(Number(searchParams.get('limit') ?? 50) || 50, 200)
    const includeReopened = searchParams.get('include_reopened') === '1'
    const signoffs = await listSignoffs(supabase, companyId, accountKey, { limit, includeReopened })
    return NextResponse.json({ data: { signoffs } })
  },
)

/**
 * POST /api/reconciliation/accounts/{accountKey}/signoff
 *
 * "Markera som avstämd t.o.m. <datum>". Body { through_date, note?, force?,
 * dry_run? }. Refused (400 + code, plus details.unexplained_difference on
 * NOT_RECONCILED) unless the account is reconciled through the date, or
 * force + note is given. The dialog sends dry_run first so what it shows is
 * exactly what the real call will judge. On a bank account the preview, the
 * result and the NOT_RECONCILED details also carry bank_balance (the bank's
 * balance against the books on the date) and warning, which never blocks.
 */
export const POST = withRouteContext<{ params: Promise<{ accountKey: string }> }>(
  'reconciliation.accounts.signoff.create',
  async (request, { supabase, user, companyId }, { params }) => {
    const { accountKey } = await params
    if (!AccountKeySchema.safeParse(accountKey).success) {
      return NextResponse.json({ error: 'Okänt konto' }, { status: 404 })
    }
    let body: unknown
    try {
      body = await request.json()
    } catch {
      // A body that cannot be read as JSON is the caller's error: answered as a 400.
      return NextResponse.json({ error: 'Ogiltig JSON' }, { status: 400 })
    }
    const parsed = SignoffBodySchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: 'Ogiltig body: through_date (ÅÅÅÅ-MM-DD) krävs' }, { status: 400 })
    }
    try {
      const result = await signOffAccount(
        supabase,
        companyId,
        user.id,
        accountKey,
        {
          through_date: parsed.data.through_date,
          note: parsed.data.note ?? null,
          force: parsed.data.force,
          external_balance: parsed.data.external_balance ?? null,
        },
        { dryRun: parsed.data.dry_run === true },
      )
      if (!result) {
        return NextResponse.json({ error: 'Okänt konto för det här företaget' }, { status: 404 })
      }
      return NextResponse.json({ data: result })
    } catch (err) {
      if (err instanceof ReconciliationSignoffError) {
        const status = err.code === 'SIGNOFF_NOT_FOUND' ? 404 : err.code === 'SIGNOFF_RACE' ? 409 : 400
        // The refusal text reaches the user as written (the codes are
        // registered with thrown_message_sv; before that the mapper fell
        // through to "Något gick fel. Försök igen."). details (the unexplained
        // amount on NOT_RECONCILED) lets the dialog name the difference when
        // it previews the sign-off with dry_run.
        return NextResponse.json(
          { error: getErrorMessage(err), code: err.code, ...(err.details ? { details: err.details } : {}) },
          { status },
        )
      }
      throw err
    }
  },
  { requireWrite: true },
)
