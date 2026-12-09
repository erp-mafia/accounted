/**
 * DELETE /api/v1/me/devices/{token}
 *
 * The phone app removes its push token when the person signs out, so the
 * phone is no longer notified (lib/notifications/push-devices.ts). Only the
 * calling person's own token is removed; another person's, or one that is
 * not registered, answers 404 and is left alone.
 */

import { noContent } from '@/lib/api/v1/response'
import { NoBodyResponse, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { isExpoPushToken, removePushDevice } from '@/lib/notifications/push-devices'

registerEndpoint({
  operation: 'me.devices.remove',
  method: 'DELETE',
  path: '/api/v1/me/devices/:token',
  summary: 'Remove the phone\'s push token when the person signs out.',
  description:
    'Removes the Expo push token from the signed-in person\'s devices, so the phone is no longer notified. URL-encode the token in the path (ExponentPushToken%5B...%5D). Answers 204; 404 when the person has no such token.',
  useWhen: 'The person signs out of the phone app.',
  doNotUseFor: 'Revoking the app\'s access: revoke its key under Agenter, which also stops its notifications.',
  pitfalls: [
    'Call it before the key is revoked: a revoked key can no longer call it (its notifications stop anyway).',
    'A 404 means there was nothing to remove; treat it as done.',
  ],
  example: { response: {} },
  scope: 'authenticated',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: false,
  response: { success: NoBodyResponse },
})

/** The token from the path, decoded once when the client encoded its brackets. */
function tokenOf(raw: string): string {
  try {
    return raw.includes('%') ? decodeURIComponent(raw) : raw
  } catch {
    // A malformed escape is no Expo token either: the caller answers it 400.
    return raw
  }
}

export const DELETE = withApiV1<{ params: Promise<{ token: string }> }>('me.devices.remove', async (_request, ctx, { params }) => {
  const token = tokenOf((await params).token)
  if (!isExpoPushToken(token)) {
    return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: { field: 'token', message: 'Expected an Expo push token: ExponentPushToken[...].' },
    })
  }
  const removed = await removePushDevice(ctx.supabase, { userId: ctx.userId, token })
  if (!removed) return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  return noContent({ requestId: ctx.requestId })
})
