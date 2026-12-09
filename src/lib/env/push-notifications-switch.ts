/**
 * PUSH_NOTIFICATIONS: which push service the server sends phone
 * notifications through. `expo` sends through Expo's push service
 * (lib/notifications/expo-push.ts); unset, or any other value, sends nothing.
 * A self-hosted install that runs no phone app leaves it unset and pushes
 * nothing.
 *
 * EXPO_ACCESS_TOKEN: the Expo access token, sent as the bearer when set. It is
 * required by Expo only when the project turned on enhanced push security.
 *
 * Read on every call, so a change applies without a redeploy of the code.
 */
type Env = Record<string, string | undefined>

export type PushProvider = 'expo'

/** The push service phone notifications go through, or null when none is configured. */
export function pushProvider(env: Env = process.env): PushProvider | null {
  return env.PUSH_NOTIFICATIONS?.trim().toLowerCase() === 'expo' ? 'expo' : null
}

/** The Expo access token, or null when none is set. */
export function expoAccessToken(env: Env = process.env): string | null {
  const token = env.EXPO_ACCESS_TOKEN?.trim()
  return token ? token : null
}
