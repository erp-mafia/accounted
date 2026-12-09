import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { dropDeviceTokens, isExpoPushToken, liveDeviceTokens, registerPushDevice, removePushDevice } from '../push-devices'

const USER = 'a0000000-0000-4000-8000-000000000001'
const OTHER = 'a0000000-0000-4000-8000-000000000002'
const KEY = 'k0000000-0000-4000-8000-000000000001'
const REVOKED_KEY = 'k0000000-0000-4000-8000-000000000002'
const TOKEN = 'ExponentPushToken[abcdefghijklmnopqrstuv]'

describe('isExpoPushToken', () => {
  it('takes an Expo push token and nothing else', () => {
    expect(isExpoPushToken(TOKEN)).toBe(true)
    expect(isExpoPushToken('ExpoPushToken[abc-DEF_123]')).toBe(true)
    for (const value of ['', 'abc', 'ExponentPushToken[]', 'ExponentPushToken[a b]', `ExponentPushToken[${'a'.repeat(181)}]`, 42, null]) {
      expect(isExpoPushToken(value), String(value)).toBe(false)
    }
  })
})

describe('registerPushDevice', () => {
  it('upserts on the token, so a repeat refreshes it and another person\'s token moves', async () => {
    const device = { token: TOKEN, platform: 'ios', app_version: '1.0.0', created_at: '2026-12-09T08:00:00Z', updated_at: '2026-12-09T08:00:00Z' }
    const mock = createTableMockSupabase({ device_push_tokens: { data: device } })

    const registered = await registerPushDevice(mock.supabase as never, { userId: USER, token: TOKEN, platform: 'ios', appVersion: '1.0.0', apiKeyId: KEY })

    expect(registered).toEqual(device)
    expect(mock.findCall('device_push_tokens', 'upsert')).toEqual([
      { user_id: USER, token: TOKEN, platform: 'ios', app_version: '1.0.0', api_key_id: KEY },
      { onConflict: 'token' },
    ])
  })

  it('throws when the write fails', async () => {
    const mock = createTableMockSupabase({ device_push_tokens: { error: { message: 'boom', code: 'XX000' } } })
    await expect(registerPushDevice(mock.supabase as never, { userId: USER, token: TOKEN, platform: 'ios' })).rejects.toThrow()
  })
})

describe('removePushDevice', () => {
  it('removes only the person\'s own token and says whether there was one', async () => {
    const found = createTableMockSupabase({ device_push_tokens: { data: [{ token: TOKEN }] } })
    expect(await removePushDevice(found.supabase as never, { userId: USER, token: TOKEN })).toBe(true)
    expect(found.findCalls('device_push_tokens', 'eq')).toEqual([
      ['user_id', USER],
      ['token', TOKEN],
    ])

    const none = createTableMockSupabase({ device_push_tokens: { data: [] } })
    expect(await removePushDevice(none.supabase as never, { userId: USER, token: TOKEN })).toBe(false)
  })
})

describe('liveDeviceTokens', () => {
  it('keeps tokens without a key and those whose key is live, and drops the ones whose key is revoked', async () => {
    const mock = createTableMockSupabase({
      device_push_tokens: {
        data: [
          { user_id: USER, token: 'ExponentPushToken[a]', api_key_id: null },
          { user_id: USER, token: 'ExponentPushToken[b]', api_key_id: KEY },
          { user_id: OTHER, token: 'ExponentPushToken[c]', api_key_id: REVOKED_KEY },
        ],
      },
      api_keys: { data: [{ id: KEY }] },
    })

    expect(await liveDeviceTokens(mock.supabase as never, [USER, OTHER, USER])).toEqual([
      { userId: USER, token: 'ExponentPushToken[a]' },
      { userId: USER, token: 'ExponentPushToken[b]' },
    ])
    expect(mock.findCall('device_push_tokens', 'in')).toEqual(['user_id', [USER, OTHER]])
    expect(mock.findCall('api_keys', 'in')).toEqual(['id', [KEY, REVOKED_KEY]])
    expect(mock.findCall('api_keys', 'is')).toEqual(['revoked_at', null])
  })
})

describe('dropDeviceTokens', () => {
  it('deletes exactly the tokens named', async () => {
    const mock = createTableMockSupabase({ device_push_tokens: { data: null } })
    await dropDeviceTokens(mock.supabase as never, [TOKEN, TOKEN])
    expect(mock.findCall('device_push_tokens', 'in')).toEqual(['token', [TOKEN]])
    expect(mock.findCall('device_push_tokens', 'delete')).toBeDefined()
  })
})
