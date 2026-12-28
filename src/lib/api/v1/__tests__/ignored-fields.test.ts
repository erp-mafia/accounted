/**
 * Which fields of a write request a body schema drops (../ignored-fields.ts),
 * and how withApiV1 says so in meta.warnings: on a write, a dry run and a
 * staging, stored with the answer a retry gets, and never at the price of the
 * write's own answer.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { z } from 'zod'

const externalReportGuard = vi.hoisted(() => vi.fn())
vi.mock('@/lib/import/sie-period-read', () => ({ withSIEExternalReport: externalReportGuard }))

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})

const getMultiUserStateMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: (...args: unknown[]) => getMultiUserStateMock(...args) }
})

vi.mock('@/lib/api/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/idempotency')>('@/lib/api/idempotency')
  return { ...actual, claimIdempotencyKey: vi.fn(), checkIdempotencyKey: vi.fn() }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { claimIdempotencyKey } from '@/lib/api/idempotency'
import { ignoredFields, withIgnoredFieldsWarning } from '../ignored-fields'
import { dryRunPreview } from '../dry-run'
import { v1ErrorResponseFromCode } from '../errors'
import { registerEndpoint } from '../registry'
import { created, ok } from '../response'
import { withApiV1 } from '../with-api-v1'

describe('ignoredFields', () => {
  const Day = z.object({ work_date: z.string(), start_time: z.string().optional() })

  it('names the keys a schema drops, and says nothing about the ones it keeps', () => {
    const schema = z.object({ name: z.string(), note: z.string().nullable().optional() })
    expect(ignoredFields(schema, { name: 'Anna', note: null })).toEqual([])
    expect(ignoredFields(schema, { name: 'Anna', nmae: 'Anna', id: 1 })).toEqual(['nmae', 'id'])
  })

  it('names a field on the items of a list once, however many items carry it', () => {
    const schema = z.object({ days: z.array(Day) })
    const days = [
      { work_date: '2026-03-02', start: '08:00' },
      { work_date: '2026-03-03', start: '08:00', end: '17:00' },
    ]
    expect(ignoredFields(schema, { days })).toEqual(['days[].start', 'days[].end'])
    expect(ignoredFields(z.array(Day), days)).toEqual(['[].start', '[].end'])
  })

  it('looks through optional, nullable, default and transform, and into a nested object', () => {
    const schema = z.object({
      address: z.object({ city: z.string() }).nullable().optional(),
      settings: z.object({ on: z.boolean() }).default({ on: true }),
      customer: z.object({ name: z.string() }).transform((v) => v.name),
    })
    const body = { address: { city: 'Lund', zip: '1' }, settings: { on: true, off: 1 }, customer: { name: 'A', age: 2 } }
    expect(ignoredFields(schema, body)).toEqual(['address.zip', 'settings.off', 'customer.age'])
    expect(ignoredFields(schema, { address: null })).toEqual([])
  })

  it('judges a union by the option that took the value', () => {
    const schema = z.object({
      target: z.union([
        z.object({ kind: z.literal('invoice'), invoice_id: z.string() }),
        z.object({ kind: z.literal('account'), account: z.string() }),
      ]),
    })
    expect(ignoredFields(schema, { target: { kind: 'account', account: '1930' } })).toEqual([])
    expect(ignoredFields(schema, { target: { kind: 'account', account: '1930', invoice_id: 'x' } })).toEqual(['target.invoice_id'])
  })

  it('leaves the keys of a record, a loose object, an unknown and a preprocessed value alone', () => {
    const schema = z.object({
      dimensions: z.record(z.string(), z.string()),
      loose: z.looseObject({ a: z.string() }),
      anything: z.unknown(),
      renamed: z.preprocess((v) => v, z.object({ a: z.string() })),
    })
    expect(
      ignoredFields(schema, { dimensions: { 6: 'P1' }, loose: { a: '1', b: '2' }, anything: { x: 1 }, renamed: { a: '1', b: '2' } }),
    ).toEqual([])
    expect(ignoredFields(z.object({ rows: z.record(z.string(), Day) }), { rows: { a: { work_date: '', foo: 1 } } })).toEqual(['rows.a.foo'])
  })

  it('cuts a long name and replaces what Postgres cannot store: the answer is kept for a retry', () => {
    const half = '\uD83D'
    const schema = z.object({ days: z.array(Day), rows: z.record(z.string(), Day) })
    const names = ignoredFields(schema, {
      'a\u0000b': 1,
      [`c${half}`]: 1,
      // The cut falls in the middle of the emoji.
      [`${'d'.repeat(99)}\uD83D\uDE00`]: 1,
      ['e'.repeat(1_000_000)]: 1,
      days: [{ work_date: '', 'f\ng': 1 }],
      rows: { ['h'.repeat(1_000_000)]: { work_date: '', i: 1 } },
    })
    expect(names).toEqual([
      'a\uFFFDb',
      'c\uFFFD',
      `${'d'.repeat(99)}\uFFFD...`,
      `${'e'.repeat(100)}...`,
      'days[].f\uFFFDg',
      `rows.${'h'.repeat(100)}....i`,
    ])
  })

  it('names every field sent to an endpoint that takes no body, and nothing when none was sent', () => {
    expect(ignoredFields(undefined, { note: 'x' })).toEqual(['note'])
    expect(ignoredFields(undefined, undefined)).toEqual([])
    expect(ignoredFields(undefined, {})).toEqual([])
  })
})

describe('withIgnoredFieldsWarning', () => {
  it('spells out ten fields, counts the rest and lists them as data', async () => {
    const fields = Array.from({ length: 12 }, (_, i) => `f${i}`)
    const body = await (await withIgnoredFieldsWarning(ok({}, { requestId: 'req_1' }), fields)).json()
    const [warning] = body.meta.warnings
    expect(warning.message_en).toContain('f0, f1, f2, f3, f4, f5, f6, f7, f8, f9 and 2 more.')
    expect(warning.message_sv).toContain('f9 och 2 till.')
    expect(warning.details.ignored_fields).toEqual(fields)
  })

  it('leaves an answer without the envelope as it is: an error, a 204, a file', async () => {
    const file = new Response('%PDF', { headers: { 'content-type': 'application/pdf' } })
    const empty = new NextResponse(null, { status: 204 })
    const refused = NextResponse.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })
    const bare = NextResponse.json({ done: true })
    const broken = new Response('not json', { headers: { 'content-type': 'application/json' } })
    for (const response of [file, empty, refused, bare, broken]) {
      expect(await withIgnoredFieldsWarning(response, ['x'])).toBe(response)
    }
  })
})

const COMPANY = '8fd5b1f4-0000-4000-8000-000000000001'
const URL_BASE = `https://x.test/api/v1/companies/${COMPANY}/ignored-fields-test`

const Body = z.object({ days: z.array(z.object({ work_date: z.string(), start_time: z.string().optional() })) })

/** A schema that cannot be asked again after the write: its check throws. */
const Throwing = z.object({
  days: z.union([
    z.array(z.object({})).refine(() => {
      throw new Error('boom')
    }),
  ]),
})

for (const [operation, path, body] of [
  ['test.ignored-fields', '/api/v1/companies/:companyId/ignored-fields-test', Body],
  ['test.ignored-fields-throwing', '/api/v1/companies/:companyId/ignored-fields-throwing-test', Throwing],
  ['test.ignored-fields-no-body', '/api/v1/companies/:companyId/ignored-fields-no-body-test', undefined],
] as const) {
  registerEndpoint({
    operation,
    method: 'POST',
    path,
    summary: `${operation} (test fixture).`,
    description: 'Fixture registration for the ignored-field tests.',
    useWhen: 'never: test fixture',
    doNotUseFor: 'anything outside this test file',
    pitfalls: [],
    example: { response: {} },
    scope: 'payroll:write',
    risk: 'low',
    idempotent: false,
    reversible: false,
    dryRunSupported: true,
    stageSupported: true,
    request: body ? { body } : undefined,
    response: { success: z.object({}) },
  })
}

const membership = {
  from: vi.fn().mockReturnValue({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          is: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({ data: { company_id: COMPANY, role: 'owner' }, error: null }),
          }),
        }),
      }),
    }),
  }),
}

beforeEach(() => {
  vi.clearAllMocks()
  externalReportGuard.mockImplementation((_s, _c, _op, read) => read())
  getMultiUserStateMock.mockResolvedValue({ state: 'entitled', graceEndsAt: null })
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY,
    scopes: ['payroll:write'],
    mode: 'live',
  } as never)
  vi.mocked(createServiceClientNoCookies).mockReturnValue(membership as never)
})

type CompanyRoute = { params: Promise<{ companyId: string }> }
type Handler = Parameters<typeof withApiV1<CompanyRoute>>[1]

async function send(
  handler: Handler,
  body: unknown,
  opts: { query?: string; headers?: Record<string, string>; operation?: string } = {},
) {
  const run = withApiV1<CompanyRoute>(opts.operation ?? 'test.ignored-fields', handler)
  const res = await run(
    new Request(`${URL_BASE}${opts.query ?? ''}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer gnubok_sk_x', ...opts.headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ companyId: COMPANY }) },
  )
  return { res, json: await res.json().catch(() => null) }
}

const MISSPELT = { days: [{ work_date: '2026-03-02', start: '08:00' }] }
const CLEAN = { days: [{ work_date: '2026-03-02', start_time: '08:00' }] }
const saved: Handler = async (_request, ctx) => created({ count: 1 }, { requestId: ctx.requestId })

describe('withApiV1: a write says which fields it ignored', () => {
  it('names them in meta.warnings, with the status, data and headers of the write', async () => {
    const { res, json } = await send(saved, MISSPELT)
    expect(res.status).toBe(201)
    expect(res.headers.get('X-Request-Id')).toBe(json.meta.request_id)
    expect(json.data).toEqual({ count: 1 })
    expect(json.meta.warnings).toEqual([
      expect.objectContaining({ code: 'UNKNOWN_FIELDS_IGNORED', details: { ignored_fields: ['days[].start'] } }),
    ])
  })

  it('says nothing about a clean request', async () => {
    const { json } = await send(saved, CLEAN)
    expect(json.meta.warnings).toBeUndefined()
  })

  it('comes after the warnings the endpoint gives itself', async () => {
    const own = { code: 'OWN_WARNING', message_sv: 'a', message_en: 'b' }
    const { json } = await send(async (_r, ctx) => ok({}, { requestId: ctx.requestId, warnings: [own] }), MISSPELT)
    expect(json.meta.warnings.map((w: { code: string }) => w.code)).toEqual(['OWN_WARNING', 'UNKNOWN_FIELDS_IGNORED'])
  })

  it('tells a dry run the same, so it is seen before anything is written', async () => {
    const { res, json } = await send(
      async (_r, ctx) => dryRunPreview({ count: 1 }, { requestId: ctx.requestId, log: ctx.log }),
      MISSPELT,
      { query: '?dry_run=true' },
    )
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    expect(json.meta.warnings[0].details.ignored_fields).toEqual(['days[].start'])
  })

  it('reads the body as its handler does, whatever Content-Type came with it', async () => {
    // `curl -d` says application/x-www-form-urlencoded unless told otherwise.
    for (const type of ['application/x-www-form-urlencoded', 'application/octet-stream', 'text/plain']) {
      const { json } = await send(
        async (request, ctx) => created({ days: (await request.json()).days.length }, { requestId: ctx.requestId }),
        MISSPELT,
        { headers: { 'Content-Type': type } },
      )
      expect(json.data, type).toEqual({ days: 1 })
      expect(json.meta.warnings?.[0].details.ignored_fields, type).toEqual(['days[].start'])
    }
  })

  it('knows that a staged write reads `reason` for its approver, and that a plain one does not', async () => {
    const body = { ...MISSPELT, reason: 'Timmar från kassan' }
    const staged = await send(saved, body, { query: '?stage=true' })
    expect(staged.json.meta.warnings[0].details.ignored_fields).toEqual(['days[].start'])
    const plain = await send(saved, body)
    expect(plain.json.meta.warnings[0].details.ignored_fields).toEqual(['days[].start', 'reason'])
  })

  it('names what is sent to a write that takes no body', async () => {
    const { json } = await send(saved, { note: 'x' }, { operation: 'test.ignored-fields-no-body' })
    expect(json.meta.warnings[0].details.ignored_fields).toEqual(['note'])
  })

  it('leaves a refusal alone: nothing was saved, and it names its own reason', async () => {
    const { res, json } = await send(
      async (_r, ctx) => v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId }),
      MISSPELT,
    )
    expect(res.status).toBe(400)
    expect(json.error.code).toBe('VALIDATION_ERROR')
    expect(json.meta).toBeUndefined()
  })

  it('stores the warning with the answer, so a retry with the same key reads it too', async () => {
    const claim = { complete: vi.fn().mockResolvedValue(undefined), release: vi.fn().mockResolvedValue(undefined) }
    vi.mocked(claimIdempotencyKey).mockResolvedValue({ kind: 'claimed', claim } as never)
    const { json } = await send(saved, MISSPELT, { headers: { 'Idempotency-Key': 'k-1' } })
    expect(claim.release).not.toHaveBeenCalled()
    expect(claim.complete).toHaveBeenCalledWith('success', json)
    expect(json.meta.warnings[0].code).toBe('UNKNOWN_FIELDS_IGNORED')
  })

  it("keeps the write's answer and its key when the fields cannot be named", async () => {
    const claim = { complete: vi.fn().mockResolvedValue(undefined), release: vi.fn().mockResolvedValue(undefined) }
    vi.mocked(claimIdempotencyKey).mockResolvedValue({ kind: 'claimed', claim } as never)
    const { res, json } = await send(saved, MISSPELT, {
      headers: { 'Idempotency-Key': 'k-2' },
      operation: 'test.ignored-fields-throwing',
    })
    expect(res.status).toBe(201)
    expect(json).toMatchObject({ data: { count: 1 } })
    expect(json.meta.warnings).toBeUndefined()
    expect(claim.release).not.toHaveBeenCalled()
    expect(claim.complete).toHaveBeenCalledWith('success', json)
  })
})
