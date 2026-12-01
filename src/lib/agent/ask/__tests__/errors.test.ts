/**
 * isAiProviderUnavailable against the errors the real SDK throws, not
 * hand-built look-alikes: the Bedrock client is driven over a response that
 * Bedrock could send, so the error reaching the route has the shape it has in
 * production.
 */
import { describe, it, expect } from 'vitest'
import { crc32 } from 'node:zlib'
import AnthropicBedrock from '@anthropic-ai/bedrock-sdk'
import { isAiProviderUnavailable } from '../errors'

/** One AWS event-stream message: prelude, string headers, payload, CRCs. */
function eventStreamMessage(headers: Record<string, string>, payload: string): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const headerBytes: number[] = []
  for (const [name, value] of Object.entries(headers)) {
    const n = encoder.encode(name)
    const v = encoder.encode(value)
    // name length, name, value type 7 (string), value length (uint16), value
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v)
  }
  const body = encoder.encode(payload)
  const total = 12 + headerBytes.length + body.length + 4
  const message = new Uint8Array(total)
  const view = new DataView(message.buffer)
  view.setUint32(0, total)
  view.setUint32(4, headerBytes.length)
  view.setUint32(8, crc32(message.subarray(0, 8)))
  message.set(headerBytes, 12)
  message.set(body, 12 + headerBytes.length)
  view.setUint32(total - 4, crc32(message.subarray(0, total - 4)))
  return message
}

/** A stream that answered 200 and then carried Bedrock's exception event. */
function streamFailingWith(exceptionType: string, payload: string) {
  return eventStreamMessage(
    {
      ':message-type': 'exception',
      ':exception-type': exceptionType,
      ':content-type': 'application/json',
    },
    payload,
  )
}

/** What a streamed answer (the support assistant's path) throws on this response. */
async function streamedAnswerError(fetchImpl: typeof fetch): Promise<unknown> {
  const client = new AnthropicBedrock({ skipAuth: true, awsRegion: 'eu-north-1', maxRetries: 0, fetch: fetchImpl })
  return client.messages
    .stream({ model: 'eu.anthropic.claude-test', max_tokens: 16, messages: [{ role: 'user', content: 'Hej' }] })
    .finalMessage()
    .then(
      () => {
        throw new Error('the stream was expected to fail')
      },
      (err: unknown) => err,
    )
}

function respondWith(body: Uint8Array<ArrayBuffer>): typeof fetch {
  return async () =>
    new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream' } })
}

describe('isAiProviderUnavailable', () => {
  it('reads Bedrock "unable to process your request" inside a stream as the provider being down', async () => {
    const err = await streamedAnswerError(
      respondWith(streamFailingWith('serviceUnavailableException', '{"message":"Bedrock is unable to process your request."}')),
    )
    // The shape production logged: no status, the event's JSON as the message.
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('{"message":"Bedrock is unable to process your request."}')
    expect((err as { status?: unknown }).status).toBeUndefined()
    expect(isAiProviderUnavailable(err)).toBe(true)
  })

  it('reads the other provider-side stream exceptions the same way, by the event and not its wording', async () => {
    for (const type of ['serviceUnavailableException', 'internalServerException', 'throttlingException', 'modelTimeoutException']) {
      const err = await streamedAnswerError(respondWith(streamFailingWith(type, '{"message":"x"}')))
      expect({ type, unavailable: isAiProviderUnavailable(err) }).toEqual({ type, unavailable: true })
    }
  })

  it('keeps a validation exception inside a stream as our own failure', async () => {
    const err = await streamedAnswerError(respondWith(streamFailingWith('validationException', '{"message":"bad input"}')))
    expect(isAiProviderUnavailable(err)).toBe(false)
  })

  it('reads a request that never reached the provider as the provider being unreachable', async () => {
    const err = await streamedAnswerError(async () => {
      throw new TypeError('fetch failed')
    })
    expect(isAiProviderUnavailable(err)).toBe(true)
  })

  it('reads a 5xx or 429 answer as unavailable and any other 4xx as our own failure', () => {
    expect(isAiProviderUnavailable(Object.assign(new Error('503'), { status: 503 }))).toBe(true)
    expect(isAiProviderUnavailable(Object.assign(new Error('429'), { status: 429 }))).toBe(true)
    expect(isAiProviderUnavailable(Object.assign(new Error('502'), { statusCode: 502 }))).toBe(true)
    expect(isAiProviderUnavailable(Object.assign(new Error('400'), { status: 400 }))).toBe(false)
    expect(isAiProviderUnavailable(new Error('boom'))).toBe(false)
    expect(isAiProviderUnavailable(null)).toBe(false)
  })
})
