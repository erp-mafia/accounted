/**
 * The push tokens of a person's phones (device_push_tokens): registering one
 * when the app signs in or is given a new token, removing it when the app
 * signs out, reading the tokens a notification goes to, and dropping the ones
 * the push service no longer knows.
 *
 * One row per token, whoever registered it last: a phone handed to another
 * person who signs in there moves to that person. A token registered through
 * an API key goes with the key: deleting the key removes it (the foreign
 * key), and a token whose key is revoked is not pushed to (liveDeviceTokens).
 *
 * Service role only: a person's session reads and removes its own rows under
 * RLS, but every write here runs on the server. Every query filters by the
 * person, or by the tokens a notification was just sent to.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'

export const PUSH_PLATFORMS = ['ios', 'android'] as const
export type PushPlatform = (typeof PUSH_PLATFORMS)[number]

/** Characters in a token, as the table holds it. */
export const PUSH_TOKEN_MAX = 200

/** Characters in an app version, as the table holds it. */
export const APP_VERSION_MAX = 40

/** An Expo push token: ExponentPushToken[...] (or the newer ExpoPushToken[...]). */
const EXPO_PUSH_TOKEN = /^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{1,180}\]$/

export function isExpoPushToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= PUSH_TOKEN_MAX && EXPO_PUSH_TOKEN.test(value)
}

export interface PushDevice {
  token: string
  platform: PushPlatform
  app_version: string | null
  created_at: string
  updated_at: string
}

export interface RegisterPushDeviceInput {
  userId: string
  token: string
  platform: PushPlatform
  appVersion?: string | null
  /** The API key the app registers through, when it does. */
  apiKeyId?: string | null
}

const DEVICE_COLUMNS = 'token, platform, app_version, created_at, updated_at'

/** Registers the token for the person, or refreshes it; a token registered by someone else moves to them. */
export async function registerPushDevice(service: SupabaseClient, input: RegisterPushDeviceInput): Promise<PushDevice> {
  const { data, error } = await service
    .from('device_push_tokens')
    .upsert(
      {
        user_id: input.userId,
        token: input.token,
        platform: input.platform,
        app_version: input.appVersion ?? null,
        api_key_id: input.apiKeyId ?? null,
      },
      { onConflict: 'token' },
    )
    .select(DEVICE_COLUMNS)
    .single()
  if (error) throw dbError(error)
  return data as PushDevice
}

/** Removes the person's token. Answers whether there was one: another person's token is never touched. */
export async function removePushDevice(service: SupabaseClient, input: { userId: string; token: string }): Promise<boolean> {
  const { data, error } = await service
    .from('device_push_tokens')
    .delete()
    .eq('user_id', input.userId)
    .eq('token', input.token)
    .select('token')
  if (error) throw dbError(error)
  return (data ?? []).length > 0
}

export interface DeviceToken {
  userId: string
  token: string
}

/**
 * The tokens of these people that a notification may go to: every token
 * registered without a key, and those whose key is not revoked. Throws when
 * a read fails.
 */
export async function liveDeviceTokens(service: SupabaseClient, userIds: readonly string[]): Promise<DeviceToken[]> {
  const rows: Array<{ user_id: string; token: string; api_key_id: string | null }> = []
  for (const slice of chunk([...new Set(userIds)], ID_READ_CHUNK)) {
    const { data, error } = await service.from('device_push_tokens').select('user_id, token, api_key_id').in('user_id', slice)
    if (error) throw dbError(error)
    rows.push(...((data ?? []) as typeof rows))
  }
  const keyIds = [...new Set(rows.flatMap((row) => (row.api_key_id ? [row.api_key_id] : [])))]
  const liveKeys = new Set<string>()
  for (const slice of chunk(keyIds, ID_READ_CHUNK)) {
    const { data, error } = await service.from('api_keys').select('id').in('id', slice).is('revoked_at', null)
    if (error) throw dbError(error)
    for (const key of (data ?? []) as Array<{ id: string }>) liveKeys.add(key.id)
  }
  return rows.filter((row) => !row.api_key_id || liveKeys.has(row.api_key_id)).map((row) => ({ userId: row.user_id, token: row.token }))
}

/** Deletes the tokens the push service said no longer reach a device. Throws when the delete fails. */
export async function dropDeviceTokens(service: SupabaseClient, tokens: readonly string[]): Promise<void> {
  for (const slice of chunk([...new Set(tokens)], ID_READ_CHUNK)) {
    const { error } = await service.from('device_push_tokens').delete().in('token', slice)
    if (error) throw dbError(error)
  }
}
