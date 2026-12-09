/**
 * POST /api/v1/me/devices
 *
 * The phone app registers the push token it was given for the signed-in
 * person, on sign-in and whenever the token changes: one row per token
 * (lib/notifications/push-devices.ts), moved to this person when someone
 * else had it. The token is tied to the calling key, so revoking the app's
 * sign-in stops its notifications.
 *
 * Person-level: no company in the path, any valid key of a person; a service
 * account's key is refused (it has no phone).
 */

import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { APP_VERSION_MAX, isExpoPushToken, PUSH_PLATFORMS, registerPushDevice } from '@/lib/notifications/push-devices'

const RegisterBody = z
  .object({
    token: z
      .string()
      .refine(isExpoPushToken, 'Expected an Expo push token: ExponentPushToken[...].')
      .describe('The Expo push token the app was given (getExpoPushTokenAsync), e.g. ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx].'),
    platform: z.enum(PUSH_PLATFORMS),
    app_version: z.string().trim().min(1).max(APP_VERSION_MAX).optional().describe('The app version, e.g. 1.0.0.'),
  })
  .strict()

const PushDeviceView = z.object({
  token: z.string(),
  platform: z.enum(PUSH_PLATFORMS),
  app_version: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
})

registerEndpoint({
  operation: 'me.devices.register',
  method: 'POST',
  path: '/api/v1/me/devices',
  summary: 'Register or refresh the phone\'s push token for the signed-in person.',
  description:
    'Stores the Expo push token of the phone the app runs on for the person whose key this is, so the server can notify the phone (a question to the company, for now). Send it on sign-in and whenever the token changes; a repeat refreshes `platform`, `app_version` and the key the token is tied to. A token another person registered moves to this person. The token is tied to the calling key: revoking the key stops the notifications. Notifications are generic ("Din byrå har en fråga"); their `data` holds only `url` (the app link, se.accounted.app:/questions/{id}) and `company_id`.',
  useWhen: 'The phone app signed in, or Expo gave it a new push token.',
  doNotUseFor: 'Webhooks for an integration: POST /companies/{companyId}/webhooks. Signing out: DELETE /me/devices/{token}.',
  pitfalls: [
    'Any valid key of a person may call it, whatever its scopes; a service account\'s key is refused (403).',
    'A notification is sent only where the server has a push service configured; registering always succeeds.',
    'A token Expo reports as DeviceNotRegistered is removed: register again when the app gets a new one.',
  ],
  example: {
    request: { token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]', platform: 'ios', app_version: '1.0.0' },
    response: {
      data: {
        token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
        platform: 'ios',
        app_version: '1.0.0',
        created_at: '2026-12-09T08:00:00.000Z',
        updated_at: '2026-12-09T08:00:00.000Z',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'authenticated',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: false,
  request: { body: RegisterBody },
  response: { success: dataEnvelope(PushDeviceView) },
})

export const POST = withApiV1('me.devices.register', async (request, ctx) => {
  if (ctx.serviceAccount) {
    return v1ErrorResponseFromCode('FORBIDDEN', ctx.log, {
      requestId: ctx.requestId,
      messageSv: 'Ett tjänstekonto har ingen telefon att skicka notiser till.',
      messageEn: 'A service account has no phone to notify.',
      details: { code: 'PERSON_KEY_REQUIRED' },
    })
  }
  const raw = await readV1JsonBody(request, ctx)
  if (!raw.ok) return raw.response
  const parsed = RegisterBody.safeParse(raw.body)
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)

  const device = await registerPushDevice(ctx.supabase, {
    userId: ctx.userId,
    token: parsed.data.token,
    platform: parsed.data.platform,
    appVersion: parsed.data.app_version ?? null,
    apiKeyId: ctx.apiKeyId ?? null,
  })
  return ok(device, { requestId: ctx.requestId })
})
