/**
 * Sending phone notifications through Expo's push service
 * (https://exp.host/--/api/v2/push/send): at most 100 messages a request, and
 * one ticket back per message, in the order sent.
 *
 * A ticket with the error DeviceNotRegistered means the token reaches no
 * device any more (the app was removed, or the token was rotated): the caller
 * drops it. Any other ticket error, and a request that fails, is counted and
 * not retried: a notification is a nudge, the question waits in the list
 * either way.
 *
 * Plain fetch with a timeout; the access token (EXPO_ACCESS_TOKEN) is sent as
 * the bearer when one is set. Nothing here logs a token or a message.
 */
import { expoAccessToken } from '@/lib/env/push-notifications-switch'

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send'

/** Messages in one request, Expo's limit. */
const MESSAGES_PER_REQUEST = 100

/** How long one request may take: the sender runs inside the request that filed the question. */
const REQUEST_TIMEOUT_MS = 5000

export interface ExpoPushMessage {
  to: string
  body: string
  title?: string
  data?: Record<string, string>
  sound?: 'default'
  priority?: 'default' | 'normal' | 'high'
}

export interface ExpoPushOutcome {
  /** Messages Expo accepted. */
  sent: number
  /** Messages refused, or lost with a request that failed. */
  failed: number
  /** Tokens Expo reported as DeviceNotRegistered. */
  unregistered: string[]
}

type Ticket = { status?: unknown; details?: { error?: unknown } }

export interface SendExpoPushOptions {
  fetch?: typeof fetch
  env?: Record<string, string | undefined>
}

/** Sends the messages and reads the tickets. Never throws. */
export async function sendExpoPush(messages: readonly ExpoPushMessage[], options: SendExpoPushOptions = {}): Promise<ExpoPushOutcome> {
  const doFetch = options.fetch ?? fetch
  const accessToken = expoAccessToken(options.env)
  const outcome: ExpoPushOutcome = { sent: 0, failed: 0, unregistered: [] }
  for (let at = 0; at < messages.length; at += MESSAGES_PER_REQUEST) {
    const batch = messages.slice(at, at + MESSAGES_PER_REQUEST)
    let tickets: Ticket[] = []
    try {
      const response = await doFetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const body = (await response.json().catch(() => null)) as { data?: unknown } | null
      if (response.ok && Array.isArray(body?.data)) tickets = body.data as Ticket[]
    } catch {
      // A request that failed or timed out: every message of it counts as failed below.
    }
    batch.forEach((message, index) => {
      const ticket = tickets[index]
      if (ticket?.status === 'ok') {
        outcome.sent += 1
        return
      }
      outcome.failed += 1
      if (ticket?.details?.error === 'DeviceNotRegistered') outcome.unregistered.push(message.to)
    })
  }
  return outcome
}
