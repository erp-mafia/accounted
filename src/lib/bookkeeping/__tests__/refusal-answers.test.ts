/**
 * Every typed bookkeeping refusal answers as itself, on every door.
 *
 * isBookkeepingError says which thrown values are the engine's own typed
 * errors. Two functions turn one into an answer, each with its own list of
 * the classes: extractBookkeepingDetails (behind errorResponse for the
 * dashboard and the v1 API, and behind getStructuredError for agents) and
 * bookkeepingErrorResponse (the older dashboard routes). A class the guard
 * accepted but a list had no arm for lost its answer: ten storno and
 * year-end carry refusals answered INTERNAL_ERROR, a 500 with "Ett oväntat
 * fel uppstod", although the registry holds a 409 and a sentence for each,
 * and five more fell out of the older builder into each route's own generic
 * failure.
 *
 * So the classes are read here from the guard itself, each must have a sample
 * (./refusal-samples.ts), and each sample must reach the answer the registry
 * gives its code on every door. A class added to the guard fails this file
 * until it has a sample and a registry entry, and a class that carries fields
 * until its sample says what it answers with and both functions answer that.
 */
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import * as bookkeepingErrors from '../errors'
import { BookkeepingDatabaseError, bookkeepingErrorResponse, isBookkeepingError } from '../errors'
import { classifyError, errorResponse, getStructuredError } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { REFUSAL_SAMPLES } from './refusal-samples'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

/**
 * The classes the guard names, read from its own source: every
 * `err instanceof X` in isBookkeepingError, exported from ../errors or not.
 */
const guardSource = /export function isBookkeepingError\(err: unknown\): boolean \{([\s\S]*?)\n\}/.exec(
  fs.readFileSync(path.resolve(__dirname, '../errors.ts'), 'utf8'),
)
const namedInGuard = [...(guardSource?.[1] ?? '').matchAll(/\berr instanceof (\w+)/g)].map((match) => match[1])

/**
 * The exported error classes the guard accepts, asked of the guard itself
 * with a bare instance of each: the named ones and their subclasses.
 */
const acceptedExports = Object.entries(bookkeepingErrors)
  .filter(
    ([, exported]) =>
      typeof exported === 'function' &&
      exported.prototype instanceof Error &&
      isBookkeepingError(Object.create(exported.prototype)),
  )
  .map(([name]) => name)

const sampled = new Set(REFUSAL_SAMPLES.map((sample) => sample.error.constructor.name))

const cases = REFUSAL_SAMPLES.map((sample) => [`${sample.error.name} (${sample.error.code})`, sample] as const)

/** The registry entry of a sample's code; the first test below says every sample has one. */
function registered(code: string) {
  const entry = getErrorEntry(code)
  if (!entry) throw new Error(`${code} has no entry in lib/errors/structured-errors.ts`)
  return entry
}

describe('the classes isBookkeepingError accepts', () => {
  it('are found, both ways: the search sees the classes whose refusals answered 500', () => {
    const known = ['PaidExpenseClaimStornoError', 'CutoffCarryReversalDateError', 'AccountsNotInChartError']
    expect(namedInGuard).toEqual(expect.arrayContaining(known))
    expect(acceptedExports).toEqual(expect.arrayContaining(known))
  })

  it('each have a sample in refusal-samples.ts: the ones the guard names', () => {
    expect(namedInGuard.filter((name) => !sampled.has(name))).toEqual([])
  })

  it('each have a sample in refusal-samples.ts: the exported ones the guard accepts', () => {
    expect(acceptedExports.filter((name) => !sampled.has(name))).toEqual([])
  })

  it.each(cases)('%s is accepted and its code is registered', (_label, { error }) => {
    expect(isBookkeepingError(error)).toBe(true)
    expect(getErrorEntry(error.code)).toBeDefined()
  })

  // What a class carries beside its code is what its answer says: such a
  // sample states its details, and the doors below must then answer them. A
  // sample without details would pass on the code alone.
  it.each(cases)('%s states its details when the class carries fields', (_label, { error, details }) => {
    const carried = Object.keys(error).filter((field) => field !== 'code' && field !== 'name')
    if (carried.length > 0) expect(details, `carries ${carried.join(', ')}`).toBeDefined()
  })
})

describe('classifyError: the one classification behind every door', () => {
  it.each(cases)('%s keeps its code and carries its details', (_label, { error, details }) => {
    const classified = classifyError(error)
    expect(classified.code).toBe(error.code)
    expect(classified.details).toEqual(details)
  })
})

describe('errorResponse: the dashboard and the v1 API', () => {
  it.each(cases)('%s answers its registry status and sentence', async (_label, { error, details }) => {
    const entry = registered(error.code)
    const res = errorResponse(error, log as never, { requestId: 'req-1' })
    const body = (await res.json()) as { error: { code: string; message: string; details?: unknown } }

    expect(body.error.code).toBe(error.code)
    expect(res.status).toBe(entry.httpStatus)
    // Where the thrower composes the sentence (thrown_message_sv), the door
    // that knows the request words it: only the others are the registry's here.
    if (!entry.thrown_message_sv) expect(body.error.message).toBe(entry.message_sv)
    expect(body.error.details).toEqual(details)
  })
})

describe('getStructuredError: agents', () => {
  it.each(cases)('%s answers its code, the registry remediation and an explicit retryable', (_label, { error }) => {
    const entry = registered(error.code)
    const structured = getStructuredError(error)

    expect(structured.code).toBe(error.code)
    expect(structured.remediation).toEqual(entry.remediation)
    expect(structured.retryable).toBe(entry.retryable ?? false)
    expect(structured.message_sv.trim()).not.toBe('')
  })
})

describe('bookkeepingErrorResponse: the older dashboard routes', () => {
  it.each(cases)('%s answers its code with the registry status', async (_label, { error, details }) => {
    const entry = registered(error.code)
    const res = bookkeepingErrorResponse(error)

    expect(res, 'no arm: the route would answer its own generic failure').not.toBeNull()
    const body = (await res!.json()) as { error: { code: string; details?: unknown } }
    expect(body.error.code).toBe(error.code)
    expect(res!.status).toBe(entry.httpStatus)
    // This builder has never carried a database error's SQLSTATE.
    expect(body.error.details).toEqual(
      error instanceof BookkeepingDatabaseError ? { operation: error.operation } : details,
    )
  })
})
