import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/agent-skills/community', async (original) => ({ ...(await original<object>()), recordCommunityFeedback: vi.fn() }))

import { recordCommunityFeedback } from '@/lib/agent-skills/community'
import { eventBus } from '@/lib/events/bus'
import { isRelayWorthy } from '@/lib/events/handlers/agent-feedback-relay-handler'
import type { EventPayload } from '@/lib/events/types'
import { tools } from '../server'

const feedback = tools.find((t) => t.name === 'gnubok_feedback')!
const supabase = {} as never
let actor = 0
const call = (args: Record<string, unknown>) => feedback.execute(args, 'company-a', 'user-a', supabase, { type: 'api_key', id: `key-${++actor}` } as never)

describe('gnubok_feedback: "fungerade det?" on a community skill is an upvote', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(recordCommunityFeedback).mockResolvedValue({ vote: true })
  })

  it('turns a yes into an upvote through the same service as the Agentinstruktioner page', async () => {
    const result = await call({ context: 'Användaren: ja, det fungerade.', skill_slug: 'community/stang-dagskassan', upvote: true, sentiment: 'positive' })
    expect(result).toMatchObject({ recorded: true })
    expect(recordCommunityFeedback).toHaveBeenCalledWith(supabase, { companyId: 'company-a', userId: 'user-a', slug: 'community/stang-dagskassan', vote: true })
  })

  it('records no vote for a no', async () => {
    await call({ context: 'Nej.', skill_slug: 'community/stang-dagskassan', upvote: false })
    expect(recordCommunityFeedback).not.toHaveBeenCalled()
  })

  it('keeps the upvote even when telemetry is rate-limited', async () => {
    const sameActor = { type: 'api_key', id: 'key-rate-limited' } as never
    await feedback.execute({ context: 'Tool feedback first.' }, 'company-a', 'user-a', supabase, sameActor)
    const result = await feedback.execute({ context: 'Ja.', skill_slug: 'community/stang-dagskassan', upvote: true }, 'company-a', 'user-a', supabase, sameActor)
    expect(result).toMatchObject({ recorded: true })
    expect(recordCommunityFeedback).toHaveBeenCalledTimes(1)
  })

  it('refuses an upvote without a community skill, and an unknown one', async () => {
    await expect(call({ context: 'Ja.', upvote: true })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(call({ context: 'Ja.', skill_slug: 'month-end-close', upvote: true })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    vi.mocked(recordCommunityFeedback).mockResolvedValue(null)
    await expect(call({ context: 'Ja.', skill_slug: 'community/gone', upvote: true })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('leaves ordinary feedback untouched', async () => {
    await call({ context: 'A tool description misled me.', skill_slug: 'community/stang-dagskassan' })
    expect(recordCommunityFeedback).not.toHaveBeenCalled()
  })
})

describe('gnubok_feedback: an upvote is the user\'s own vote, not a report to support', () => {
  let delivered: Array<EventPayload<'agent.feedback'>>

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(recordCommunityFeedback).mockResolvedValue({ vote: true })
    eventBus.clear()
    // The hosted setting: a report that is worth a ticket goes to the desk.
    vi.stubEnv('AGENT_FEEDBACK_RELAY', 'true')
    vi.stubEnv('SUPPORT_RECIPIENT_EMAIL', 'support@example.test')
    delivered = []
    eventBus.on('agent.feedback', (payload) => {
      delivered.push(payload)
    })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('is praise when the agent names no sentiment, so it is saved without user_approved and never becomes a support case', async () => {
    // As the closing instruction of a community item asks for it: slug, upvote, what the user said.
    const result = await call({ context: 'Användaren: ja, det fungerade.', skill_slug: 'community/stang-dagskassan', upvote: true })
    expect(result).toMatchObject({ recorded: true })
    expect(recordCommunityFeedback).toHaveBeenCalledTimes(1)
    expect(delivered).toHaveLength(1)
    expect(delivered[0].sentiment).toBe('positive')
    expect(isRelayWorthy(delivered[0])).toBe(false)
  })

  it('waits for the yes, vote included, when the upvote carries a suggestion: that is a report', async () => {
    const report = { context: 'Ja.', skill_slug: 'community/stang-dagskassan', upvote: true, suggestion: 'Name the cash account in step 2.' }
    const sameActor = { type: 'api_key', id: 'key-upvote-with-suggestion' } as never
    await expect(feedback.execute(report, 'company-a', 'user-a', supabase, sameActor)).rejects.toMatchObject({ code: 'FEEDBACK_NEEDS_USER_APPROVAL' })
    expect(recordCommunityFeedback).not.toHaveBeenCalled()
    expect(delivered).toEqual([])

    await feedback.execute({ ...report, user_approved: true }, 'company-a', 'user-a', supabase, sameActor)
    expect(recordCommunityFeedback).toHaveBeenCalledTimes(1)
    expect(delivered).toHaveLength(1)
  })
})
