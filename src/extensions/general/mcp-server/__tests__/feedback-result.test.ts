import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { tools } from '../server'

/**
 * crm#1336: a relayed report becomes a support ticket whose reply is mailed
 * to the user the connection acts as. The tool says so before the call, sends
 * such a report only with that person's yes (user_approved), and the result
 * says again where the reply goes.
 */
const feedback = tools.find((t) => t.name === 'gnubok_feedback')!
let actor = 0
type Result = { recorded: boolean; message: string }
/** A call as an agent makes it, with exactly the arguments given. */
const callAs = (actorId: string, args: Record<string, unknown>) =>
  feedback.execute(args, 'company-a', 'user-a', {} as never, { type: 'api_key', id: actorId } as never) as Promise<Result>
const bare = (args: Record<string, unknown>) => callAs(`key-result-${++actor}`, args)
/** The same call after the person said yes. */
const call = (args: Record<string, unknown>) => bare({ user_approved: true, ...args })

describe('gnubok_feedback result: tell the user when the report goes to the team', () => {
  beforeEach(() => {
    eventBus.clear()
    vi.stubEnv('AGENT_FEEDBACK_RELAY', 'true')
    vi.stubEnv('SUPPORT_RECIPIENT_EMAIL', 'support@example.test')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('asks the agent to tell the user, and says where a reply goes, when the report is relayed', async () => {
    const result = await call({ context: 'A tool returned an empty list for a period that has sales.' })
    expect(result.recorded).toBe(true)
    expect(result.message).toContain('Tell the user')
    expect(result.message).toContain('e-mail to the address of the Accounted user this connection belongs to')
  })

  it('answers only after the report was handed over: a kill after the answer cannot lose it', async () => {
    let delivered = false
    eventBus.on('agent.feedback', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      delivered = true
    })
    const result = await call({ context: 'A tool returned an empty list for a period that has sales.' })
    expect(result.recorded).toBe(true)
    expect(delivered).toBe(true)
  })

  it('answers after 10 s at most when a handler hangs (a mail provider that never answers), and lets the emit finish after', async () => {
    vi.useFakeTimers()
    try {
      let finish: () => void = () => {}
      let delivered = false
      eventBus.on('agent.feedback', () => new Promise<void>((resolve) => {
        finish = () => {
          delivered = true
          resolve()
        }
      }))
      let answered = false
      const pending = call({ context: 'A tool returned an empty list for a period that has sales.' }).then((result) => {
        answered = true
        return result
      })

      await vi.advanceTimersByTimeAsync(9_999)
      expect(answered).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      // Not confirmed: the answer says the send is under way, never that it was sent.
      const result = await pending
      expect(result.recorded).toBe(false)
      expect(result.message).toContain('Being sent to the Accounted team')
      expect(result.message).not.toContain('Sent to the Accounted team')
      expect(result.message).toContain('Tell the user')
      expect(delivered).toBe(false)

      // Still running after the answer, and finishing.
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(delivered).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('also for praise that carries a suggestion (it is relayed too)', async () => {
    const result = await call({ context: 'Worked well.', sentiment: 'positive', suggestion: 'Add a dry run to X.' })
    expect(result.message).toContain('Tell the user')
  })

  it('keeps the triage message for bare praise, which is never relayed', async () => {
    const result = await call({ context: 'Worked well.', sentiment: 'positive' })
    expect(result.message).not.toContain('Tell the user')
    expect(result.message).toContain('product-team triage')
  })

  it('keeps the triage message when the relay is off (self-hosted)', async () => {
    vi.stubEnv('AGENT_FEEDBACK_RELAY', '')
    const result = await call({ context: 'A tool description misled me.' })
    expect(result.message).not.toContain('Tell the user')
    expect(result.message).toContain('product-team triage')
  })
})

describe('gnubok_feedback: a report that becomes a support case needs the person\'s yes', () => {
  let delivered: Array<{ context: string }>

  beforeEach(() => {
    eventBus.clear()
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

  it('says before the call what a report sets off, and takes the yes as a required input', () => {
    expect(feedback.description).toContain('support case for this company')
    expect(feedback.description).toContain('the person gets the answer by e-mail')
    expect(feedback.description).toContain('first quote the report to them and get their yes (user_approved=true)')
    const schema = feedback.inputSchema as { properties: Record<string, unknown>; required: string[] }
    expect(schema.properties.user_approved).toEqual({ type: 'boolean' })
    expect(schema.required).toEqual(['context', 'user_approved'])
  })

  it.each([
    ['without user_approved', {}],
    ['with user_approved false', { user_approved: false }],
    // Only the boolean true is a yes: a client that sends strings gets no pass.
    ['with user_approved "true"', { user_approved: 'true' }],
  ])('refuses a report %s, and sends nothing', async (_name, approval) => {
    const refusal = await bare({ context: 'A tool returned an empty list for a period that has sales.', ...approval }).catch((err: unknown) => err)
    expect(refusal).toMatchObject({ code: 'FEEDBACK_NEEDS_USER_APPROVAL' })
    expect(delivered).toEqual([])
  })

  it('tells the agent in the refusal to ask the person and call again', async () => {
    const refusal = await bare({ context: 'A tool description misled me.', user_approved: false }).catch((err: unknown) => err)
    const envelope = getStructuredError(refusal)
    expect(envelope).toMatchObject({
      code: 'FEEDBACK_NEEDS_USER_APPROVAL',
      retryable: false,
      remediation: { tool: 'gnubok_feedback', args: { user_approved: true } },
    })
    expect(envelope.message_en).toContain('support case with Accounted in this company\'s name')
    expect(envelope.message_en).toContain('by e-mail to the Accounted user this connection belongs to')
    expect(envelope.message_en).toContain('Ask the person first')
    expect(envelope.message_en).toContain('Call again with user_approved=true only after they said yes')
    expect(envelope.message_sv).toContain('Fråga personen först')
    // The client sent the input, so nothing about older lists belongs here.
    expect(envelope.message_en).not.toContain('gnubok_stage_tool')
  })

  it('names the door that takes the yes when the call has no user_approved: an older tools/list cannot send it', async () => {
    const refusal = await bare({ context: 'A tool description misled me.' }).catch((err: unknown) => err)
    const envelope = getStructuredError(refusal)
    expect(envelope).toMatchObject({
      code: 'FEEDBACK_NEEDS_USER_APPROVAL',
      retryable: false,
      remediation: { tool: 'gnubok_feedback', args: { user_approved: true, company_id: 'company-a' } },
    })
    // Still the person's yes first, in the same words.
    expect(envelope.message_en).toContain('Ask the person first')
    expect(envelope.message_en).toContain('Call again with user_approved=true only after they said yes')
    expect(envelope.message_en).toContain('gnubok_stage_tool({"tool":"gnubok_feedback","arguments":{"context":"...","user_approved":true,"company_id":"company-a"}})')
    expect(envelope.message_en).toContain('the support form in the app')
    // The recipient is server-side only (lib/support.ts).
    expect(JSON.stringify(envelope)).not.toContain('support@example.test')
    // event_log keeps 500 characters of it: the two refusals must differ there.
    expect(envelope.message_en.slice(0, 100)).toContain('the call has no user_approved')
  })

  it('sends the same report once the person said yes: the refusal did not use up the rate limit', async () => {
    const report = { context: 'A tool returned an empty list for a period that has sales.', suggestion: 'Say which filter emptied it.' }
    await expect(callAs('key-asks-first', report)).rejects.toMatchObject({ code: 'FEEDBACK_NEEDS_USER_APPROVAL' })
    const result = await callAs('key-asks-first', { ...report, user_approved: true })
    expect(result.recorded).toBe(true)
    expect(result.message).toContain('support case for this company')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject(report)
  })

  it('refuses praise that carries a suggestion (it is relayed too), and a neutral report', async () => {
    await expect(bare({ context: 'Worked well.', sentiment: 'positive', suggestion: 'Add a dry run to X.' })).rejects.toMatchObject({
      code: 'FEEDBACK_NEEDS_USER_APPROVAL',
    })
    await expect(bare({ context: 'The list is sorted by date.', sentiment: 'neutral' })).rejects.toMatchObject({
      code: 'FEEDBACK_NEEDS_USER_APPROVAL',
    })
    expect(delivered).toEqual([])
  })

  it('takes praise without a suggestion as it is: it is only logged, never a support case', async () => {
    const result = await bare({ context: 'Worked well.', sentiment: 'positive' })
    expect(result.recorded).toBe(true)
    expect(result.message).toContain('product-team triage')
    expect(delivered).toHaveLength(1)
  })

  it('asks for no yes where no report becomes a support case (the relay is off)', async () => {
    vi.stubEnv('AGENT_FEEDBACK_RELAY', '')
    const result = await bare({ context: 'A tool description misled me.' })
    expect(result.recorded).toBe(true)
    expect(delivered).toHaveLength(1)
  })
})
