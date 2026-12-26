import { NextResponse } from 'next/server'
import type { User } from '@supabase/supabase-js'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { validateBody } from '@/lib/api/validate'
import { createLogger } from '@/lib/logger'
import { SECOND_STEP_REQUIRED } from '@/lib/auth/second-step'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { accountMergeRefusalCode, hashAccountMergeToken, mergeRefusalWord } from '@/lib/auth/account-merge'
import { ACCOUNT_MERGE_TOKEN_HEADER } from '@/lib/auth/account-merge-link'

const log = createLogger('api/account/merge/confirm')

const ConfirmSchema = z.object({
  token: z.string().min(1).max(200),
})

type SignedIn = { user: User; refusal: null } | { user: null; refusal: NextResponse }

/** requireAuth's refusal, with its one 403 (the second step is owed) answered as the pages expect. */
async function signedIn(): Promise<SignedIn> {
  const auth = await requireAuth()
  if (auth.error) {
    return { user: null, refusal: auth.error.status === 403 ? errorResponseFromCode(SECOND_STEP_REQUIRED, log) : auth.error }
  }
  return { user: auth.user, refusal: null }
}

/**
 * GET /api/account/merge/confirm, with the link's token in the X-Merge-Token
 * header (never the query string: CASA 2.1.1)
 *
 * What the merge would move, for the page the mailed link opens: the other
 * login's address, the companies and byrå teams it brings and the agent keys
 * that stop (account_merge_preview). A link that cannot be merged answers its
 * refusal; a link already merged by this login answers { state: 'merged' }.
 * Only the login that asked may read it. Answers are never cached.
 */
export async function GET(request: Request) {
  const response = await describe(request)
  response.headers.set('Cache-Control', 'private, no-store')
  response.headers.set('Vary', ACCOUNT_MERGE_TOKEN_HEADER)
  return response
}

async function describe(request: Request): Promise<NextResponse> {
  const { user, refusal } = await signedIn()
  if (refusal) return refusal

  const token = request.headers.get(ACCOUNT_MERGE_TOKEN_HEADER)
  if (!token) return errorResponseFromCode('ACCOUNT_MERGE_LINK_NOT_FOUND', log)

  const service = createServiceClient()
  const { data, error } = await service.rpc('account_merge_preview', {
    p_token_hash: hashAccountMergeToken(token),
    p_into: user.id,
  })
  if (error) {
    log.error('account merge preview failed', { userId: user.id, code: error.code, detail: error.message })
    return errorResponseFromCode('ACCOUNT_MERGE_FAILED', log)
  }

  const preview = (data ?? {}) as { state?: string }
  if (preview.state === 'ready') {
    return NextResponse.json({ data: { ...preview, into_email: user.email ?? null } })
  }
  if (preview.state === 'merged') {
    return NextResponse.json({ data: { state: 'merged' } })
  }
  return errorResponseFromCode(accountMergeRefusalCode(preview.state) ?? 'ACCOUNT_MERGE_FAILED', log)
}

/**
 * POST /api/account/merge/confirm  { token }
 *
 * Merges the login the link was mailed to into the signed-in one, in one
 * transaction (merge_user_accounts, migration *_account_merge.sql): its
 * companies, teams and the person's own connections move here, its agent
 * keys stop, and it can no longer sign in. Then its auth row is banned, as an
 * erased account's is, for defence in depth. The answer carries the merged
 * login's address, which the page offers as this login's new sign-in address
 * (POST /api/account/email: the address is free now).
 *
 * requireAuth() enforces the second step where the account has one: a stolen
 * session without it cannot merge.
 */
export async function POST(request: Request) {
  const { user, refusal } = await signedIn()
  if (refusal) return refusal

  const result = await validateBody(request, ConfirmSchema)
  if (!result.success) return result.response

  const service = createServiceClient()
  const { data, error } = await service.rpc('merge_user_accounts', {
    p_token_hash: hashAccountMergeToken(result.data.token),
    p_into: user.id,
  })
  if (error) {
    const word = mergeRefusalWord(error)
    if (word) return errorResponseFromCode(accountMergeRefusalCode(word)!, log)
    log.error('account merge failed', { userId: user.id, code: error.code, detail: error.message })
    return errorResponseFromCode('ACCOUNT_MERGE_FAILED', log)
  }

  const { from_user_id: fromUserId, from_email: fromEmail, ...moved } = (data ?? {}) as Record<string, unknown> & {
    from_user_id?: string
    from_email?: string
  }

  if (fromUserId) {
    try {
      const { error: banError } = await service.auth.admin.updateUserById(fromUserId, { ban_duration: '876000h' })
      if (banError) log.error('merged login not banned', { userId: user.id, fromUserId, error: banError.message })
    } catch (err) {
      log.error('merged login not banned', { userId: user.id, fromUserId, err })
    }
  }

  log.info('accounts merged', { userId: user.id, fromUserId, moved })
  return NextResponse.json({ data: { from_email: fromEmail ?? null, moved } })
}
