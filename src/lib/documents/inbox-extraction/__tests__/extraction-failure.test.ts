import { describe, it, expect } from 'vitest'
import { APIConnectionError, APIError, APIUserAbortError } from '@anthropic-ai/sdk'
import { AiCallTimeoutError } from '@/lib/ai/call-limit'
import { classifyExtractionError, isInputRefusal } from '../extraction-failure'

/**
 * A provider that could not take the call is the one failure worth reading
 * again by itself; everything else must stay a visible, unretried failure.
 */

function sdkError(status: number, message: string, type?: string) {
  return APIError.generate(status, { type: 'error', error: { type: type ?? 'api_error', message } }, undefined, new Headers())
}

describe('classifyExtractionError', () => {
  it('reads the 2026-10-26 Bedrock answer as the provider being unavailable', () => {
    // What the Bedrock SDK threw for every upload in the outage window.
    const err = APIError.generate(503, { message: 'Bedrock is unable to process your request.' }, undefined, new Headers())
    expect(err.message).toBe('503 Bedrock is unable to process your request.')
    expect(classifyExtractionError(err)).toBe('provider_unavailable')
  })

  it.each([
    [500, 'Internal server error'],
    [502, 'Bad gateway'],
    [529, 'Overloaded'],
    [429, 'Too many requests'],
    [408, 'Request timeout'],
  ])('reads HTTP %i as the provider being unavailable', (status, message) => {
    expect(classifyExtractionError(sdkError(status, message))).toBe('provider_unavailable')
  })

  it.each([
    [400, 'messages.0.content.0.pdf: the PDF specified was not valid'],
    [401, 'invalid x-api-key'],
    [403, 'not authorized to invoke this model'],
    [404, 'model not found'],
    [413, 'request too large'],
  ])('reads HTTP %i as the document or our setup, never the provider', (status, message) => {
    expect(classifyExtractionError(sdkError(status, message, 'invalid_request_error'))).toBe('error')
  })

  it('lets the status decide over a message that sounds like an outage', () => {
    expect(classifyExtractionError(sdkError(400, 'Bedrock is unable to process your request.'))).toBe('error')
  })

  it('reads a dropped connection, with or without a status, as unavailable', () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    expect(classifyExtractionError(new APIConnectionError({ message: 'Connection error.', cause: reset }))).toBe('provider_unavailable')
    expect(classifyExtractionError(new TypeError('fetch failed', { cause: reset }))).toBe('provider_unavailable')
    expect(classifyExtractionError(Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }))).toBe('provider_unavailable')
  })

  it('reads an overloaded or throttled body as unavailable', () => {
    expect(classifyExtractionError({ error: { error: { type: 'overloaded_error' } } })).toBe('provider_unavailable')
    expect(classifyExtractionError(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }))).toBe('provider_unavailable')
    expect(classifyExtractionError(new Error('throttled'))).toBe('provider_unavailable')
  })

  it('reads a Bedrock stream event by its camelCase name, as the SDK passes on one it does not model', () => {
    const event = Object.assign(new Error('{"message":"x"}'), { name: 'modelTimeoutException' })
    expect(classifyExtractionError(new Error(event.message, { cause: event }))).toBe('provider_unavailable')
    const refused = Object.assign(new Error('{"message":"x"}'), { name: 'validationException' })
    expect(classifyExtractionError(new Error(refused.message, { cause: refused }))).toBe('error')
  })

  it('reads the OpenAI-compatible backend the same way (AI SDK statusCode, RetryError)', () => {
    const callError = Object.assign(new Error('Service Unavailable'), { name: 'AI_APICallError', statusCode: 503 })
    expect(classifyExtractionError(callError)).toBe('provider_unavailable')
    const retryError = Object.assign(new Error('Failed after 3 attempts.'), { name: 'AI_RetryError', lastError: callError })
    expect(classifyExtractionError(retryError)).toBe('provider_unavailable')
    const badRequest = Object.assign(new Error('Bad Request'), { name: 'AI_APICallError', statusCode: 400 })
    expect(classifyExtractionError(Object.assign(new Error('Failed'), { lastError: badRequest }))).toBe('error')
  })

  it('reads the reading deadline as unavailable whatever the abort threw', () => {
    expect(classifyExtractionError(new APIUserAbortError(), { deadlineReached: true })).toBe('provider_unavailable')
    // Without the deadline an abort is not a provider signal.
    expect(classifyExtractionError(new APIUserAbortError())).toBe('error')
  })

  it('reads a call our own time limit ended as unavailable: no answer in time says nothing about the document', () => {
    expect(classifyExtractionError(new AiCallTimeoutError('call_limit', 120_000, new APIUserAbortError()))).toBe('provider_unavailable')
    expect(classifyExtractionError(new AiCallTimeoutError('run_deadline', 40_000))).toBe('provider_unavailable')
  })

  it('reads a parse, schema or configuration failure as an error', () => {
    expect(classifyExtractionError(new SyntaxError('Unexpected token < in JSON at position 0'))).toBe('error')
    expect(classifyExtractionError(new Error('No AI model configured for tier "extraction"'))).toBe('error')
    expect(classifyExtractionError(new Error('Model answered without the forced tool "x"'))).toBe('error')
    expect(classifyExtractionError('a string')).toBe('error')
    expect(classifyExtractionError(null)).toBe('error')
  })

  it('stops on a cause chain that loops', () => {
    const a: Record<string, unknown> = { message: 'a' }
    const b: Record<string, unknown> = { message: 'b', cause: a }
    a.cause = b
    expect(classifyExtractionError(a)).toBe('error')
  })
})

describe('isInputRefusal', () => {
  it('reads the 2026-12-18 answer for an image the provider cannot process as a refusal of the file', () => {
    // The Bedrock SDK error as logged: the body carries only a message.
    const err = APIError.generate(400, { message: 'Could not process image' }, undefined, new Headers())
    expect(err.message).toBe('400 Could not process image')
    expect(isInputRefusal(err)).toBe(true)
  })

  it.each([413, 415, 422])('reads a %i as a refusal of the file', (status) => {
    expect(isInputRefusal(sdkError(status, 'refused', 'invalid_request_error'))).toBe(true)
  })

  it('reads a refusal inside the AI SDK retry wrapper, a cause or an AWS-shaped error', () => {
    const badRequest = Object.assign(new Error('Bad Request'), { name: 'AI_APICallError', statusCode: 400 })
    expect(isInputRefusal(Object.assign(new Error('Failed'), { lastError: badRequest }))).toBe(true)
    expect(isInputRefusal(new Error('read failed', { cause: badRequest }))).toBe(true)
    expect(isInputRefusal(Object.assign(new Error('Could not process image'), { name: 'ValidationException', $metadata: { httpStatusCode: 400 } }))).toBe(true)
  })

  it('never reads throttling, a timeout or an outage as a refusal: those are tried again', () => {
    expect(isInputRefusal(sdkError(429, 'Too many requests', 'rate_limit_error'))).toBe(false)
    expect(isInputRefusal(sdkError(408, 'Request timeout'))).toBe(false)
    expect(isInputRefusal(sdkError(500, 'Internal server error'))).toBe(false)
    expect(isInputRefusal(sdkError(529, 'Overloaded', 'overloaded_error'))).toBe(false)
    expect(isInputRefusal(new AiCallTimeoutError('call_limit', 120_000, new APIUserAbortError()))).toBe(false)
    expect(isInputRefusal(new APIConnectionError({ message: 'Connection error.' }))).toBe(false)
  })

  it('does not read a 400 about the account as a refusal of the file', () => {
    expect(isInputRefusal(sdkError(400, 'Your credit balance is too low to access the Anthropic API.', 'invalid_request_error'))).toBe(false)
    expect(isInputRefusal(Object.assign(new Error('The provided model identifier is invalid.'), { name: 'ValidationException', $metadata: { httpStatusCode: 400 } }))).toBe(false)
  })

  it('reads an error without a status as no refusal', () => {
    expect(isInputRefusal(new Error('unsupported input'))).toBe(false)
    expect(isInputRefusal(null)).toBe(false)
  })
})
