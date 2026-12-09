/**
 * A filed question reaches the phones of the people who answer it: one push
 * notification per registered device of the company's own members who keep
 * the books (owner, admin, member, through a membership of their own, not
 * the accounting firm's team), never to the person who asked.
 *
 * What a notification carries is generic on purpose: one sentence saying
 * there is a question ("Din byrå har en fråga" when a person at the
 * accounting firm asked, else that there is a question about the books), in
 * the reader's language, and as data only the app link to the question and
 * the company's id. No text of the question, no amount, no name: a lock
 * screen shows it to anyone holding the phone.
 *
 * Off unless a push service is configured (PUSH_NOTIFICATIONS, lib/env/
 * push-notifications-switch.ts): a self-hosted install without the phone app
 * sends nothing. A token the push service reports as no longer registered is
 * dropped. Never throws: the question stands whatever the notification does.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { pushProvider } from '@/lib/env/push-notifications-switch'
import { dbError } from '@/lib/errors/db-error'
import type { EventPayload } from '@/lib/events/types'
import { createLogger } from '@/lib/logger'
import { sendExpoPush, type ExpoPushMessage, type SendExpoPushOptions } from '@/lib/notifications/expo-push'
import { dropDeviceTokens, liveDeviceTokens } from '@/lib/notifications/push-devices'
import { createServiceClient } from '@/lib/supabase/server'

const log = createLogger('questions/push')

/** The app's link scheme: a notification opens the question there. */
export const APP_LINK_SCHEME = 'se.accounted.app'

/**
 * The actor_type of a question a person at the accounting firm asked
 * (BYRA_ASKER_TYPE in lib/questions/types.ts once that filer exists).
 */
const BYRA_ASKER_TYPE = 'byra_member'

type Locale = 'sv' | 'en'

const TEXTS: Record<'byra' | 'books', Record<Locale, string>> = {
  byra: { sv: 'Din byrå har en fråga', en: 'Your accounting firm has a question' },
  books: { sv: 'Du har en ny fråga om bokföringen', en: 'You have a new question about your books' },
}

/** The app link to a question. */
export function questionAppLink(questionId: string): string {
  return `${APP_LINK_SCHEME}:/questions/${questionId}`
}

export interface PushFiledQuestionDeps {
  service?: SupabaseClient
  env?: Record<string, string | undefined>
  fetch?: SendExpoPushOptions['fetch']
}

export interface PushFiledQuestionResult {
  sent: number
  failed: number
  dropped: number
}

const NOTHING: PushFiledQuestionResult = { sent: 0, failed: 0, dropped: 0 }

/**
 * Notifications one question sends at most: one request to the push service,
 * so the request that filed the question waits for at most one call. The
 * phones refreshed last of the people who answer come first.
 */
const MAX_MESSAGES_PER_QUESTION = 100

/** The people a question goes to: the company's own members who keep the books, without the person who asked. */
async function recipientsOf(service: SupabaseClient, companyId: string, askerId: string | null): Promise<string[]> {
  const { data, error } = await service.from('company_members').select('user_id, role, source').eq('company_id', companyId)
  if (error) throw dbError(error)
  return ((data ?? []) as Array<{ user_id: string; role: string | null; source: string | null }>)
    .filter((member) => member.source !== 'team' && isBookkeepingWriterRole(member.role) && member.user_id !== askerId)
    .map((member) => member.user_id)
}

async function localesOf(service: SupabaseClient, userIds: readonly string[]): Promise<Map<string, Locale>> {
  const { data, error } = await service.from('user_preferences').select('user_id, locale').in('user_id', [...userIds])
  if (error) throw dbError(error)
  return new Map(
    ((data ?? []) as Array<{ user_id: string; locale: string | null }>).map((row) => [row.user_id, row.locale === 'en' ? 'en' : 'sv']),
  )
}

/** Sends the notifications for a question just filed. Never throws. */
export async function pushFiledQuestion(
  payload: EventPayload<'company_question.filed'>,
  deps: PushFiledQuestionDeps = {},
): Promise<PushFiledQuestionResult> {
  if (pushProvider(deps.env) !== 'expo') return NOTHING
  const context = { companyId: payload.companyId, questionId: payload.questionId }
  try {
    const service = deps.service ?? createServiceClient()
    const { data: question, error } = await service
      .from('company_questions')
      .select('id, actor_type, created_by_user_id')
      .eq('id', payload.questionId)
      .eq('company_id', payload.companyId)
      .maybeSingle()
    if (error) throw dbError(error)
    if (!question) return NOTHING
    const row = question as { id: string; actor_type: string | null; created_by_user_id: string | null }
    const byByra = row.actor_type === BYRA_ASKER_TYPE
    // A person who asked is never told about their own question; an agent's
    // question goes to the person its key acts for like to everyone else.
    const askerId = byByra ? (row.created_by_user_id ?? payload.userId) : null

    const recipients = await recipientsOf(service, payload.companyId, askerId)
    if (recipients.length === 0) return NOTHING
    const live = await liveDeviceTokens(service, recipients)
    if (live.length === 0) return NOTHING
    const devices = live.slice(0, MAX_MESSAGES_PER_QUESTION)
    if (live.length > devices.length) log.warn('question notifications capped', { ...context, devices: live.length, sent_to: devices.length })
    const locales = await localesOf(service, [...new Set(devices.map((device) => device.userId))])

    const text = TEXTS[byByra ? 'byra' : 'books']
    const messages: ExpoPushMessage[] = devices.map((device) => ({
      to: device.token,
      body: text[locales.get(device.userId) ?? 'sv'],
      sound: 'default',
      data: { url: questionAppLink(row.id), company_id: payload.companyId },
    }))
    const outcome = await sendExpoPush(messages, { fetch: deps.fetch, env: deps.env })
    if (outcome.unregistered.length > 0) await dropDeviceTokens(service, outcome.unregistered)
    const result = { sent: outcome.sent, failed: outcome.failed, dropped: outcome.unregistered.length }
    if (result.failed > 0) log.warn('some question notifications were not delivered', { ...context, ...result })
    else log.info('question notifications sent', { ...context, ...result })
    return result
  } catch (error) {
    log.warn('question notifications could not be sent', { ...context, error: error instanceof Error ? error.message : String(error) })
    return NOTHING
  }
}
