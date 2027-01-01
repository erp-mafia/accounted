/**
 * Auth-wiring tests for /api/salary/employees/[id] (GET/PATCH/DELETE).
 *
 * Exercises the route through the real withRouteContext wrapper, mocking only
 * its auth/company/write dependencies and injecting a queued Supabase mock via
 * requireAuth. Covers 401 (unauth), 403 (viewer role), and DELETE: the happy
 * path (soft delete, BFL retention), a genuine not-found (404), the
 * employees_jamkning_dates_check refusal of a legacy incomplete row (400 with
 * the validator's sentence, #2697) and any other write error (500). Before
 * #2697 every one of those was a 404 "Anställd hittades inte".
 *
 * Plus the personnummer contract on this route, which handles encrypted PII on
 * both the read and the write side:
 *   - reads expose the mask under `personnummer_masked`, never under the
 *     writable `personnummer` key (no mask round-trip into the encrypt path),
 *   - a PATCH that omits personnummer must leave the ciphertext and
 *     personnummer_last4 completely untouched,
 *   - a masked value offered as a write is refused,
 *   - a genuine new value is stored encrypted, never plaintext.
 * The empty-string / null wipe guard is pinned in personnummer-write-guard.test.ts,
 * which loosens the Zod schema to prove the defence lives in the route.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { JAMKNING_END_REQUIRED, JAMKNING_ROW_INCOMPLETE } from '@/lib/salary/jamkning-rules'
import { EXTRA_TAX_ONE_FORM } from '@/lib/salary/extra-tax'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const EMP_1 = 'fcd49043-9489-5813-aacd-a04b3e121e68'

const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getCompanyEntityType: vi.fn().mockResolvedValue('aktiebolag'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { DELETE, GET, PATCH } from '../route'
import { decryptPersonnummer, encryptPersonnummer } from '@/lib/salary/personnummer'

// The step every input write takes has its own suite (invalidate-calculation.test.ts).
vi.mock('@/lib/salary/invalidate-calculation', async (original) => ({
  ...(await original<typeof import('@/lib/salary/invalidate-calculation')>()),
  invalidateRunCalculation: vi.fn(async () => null),
  invalidateRunCalculationAgain: vi.fn(async () => undefined),
}))

const params = { params: Promise.resolve({ id: EMP_1 }) } as never

// Obviously synthetic fixtures. STORED_PNR is only ever masked, so it needs no
// check digit; NEW_PNR goes through validatePersonnummer, so its Luhn check
// digit is genuinely correct (sum over 0001010008 = 10).
const STORED_PNR = '190203040000'
const STORED_CIPHERTEXT = encryptPersonnummer(STORED_PNR)
const NEW_PNR = '190001010008'

const EXISTING_ROW = {
  id: EMP_1,
  company_id: 'company-1',
  first_name: 'Test',
  last_name: 'Testsson',
  personnummer: STORED_CIPHERTEXT,
  personnummer_last4: '0000',
  employment_type: 'employee',
  salary_type: 'monthly',
  monthly_salary: 30000,
  f_skatt_status: 'a_skatt',
  is_sidoinkomst: false,
  tax_table_number: 34,
} as const

/**
 * Supabase double that returns EXISTING_ROW on reads, records the payload handed
 * to `.update()`, and resolves the update chain with the merged row. `captured.updates`
 * staying null is the assertion that no write was attempted at all.
 */
function employeeSupabase(
  existing: Record<string, unknown> = { ...EXISTING_ROW },
  updateError: { code: string; message: string } | null = null,
  /** The company's employees, as the paged register read answers them. */
  register: Record<string, unknown>[] = [existing],
) {
  const captured: { updates: Record<string, unknown> | null } = { updates: null }

  function chainFor(state: { isUpdate: boolean; isList?: boolean }): unknown {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          if (state.isUpdate && updateError) {
            return (resolve: (v: unknown) => void) => resolve({ data: null, error: updateError })
          }
          if (state.isList) {
            return (resolve: (v: unknown) => void) => resolve({ data: register, error: null })
          }
          const data = state.isUpdate ? { ...existing, ...(captured.updates ?? {}) } : existing
          return (resolve: (v: unknown) => void) => resolve({ data, error: null })
        }
        return (...args: unknown[]) => {
          if (prop === 'update') {
            state.isUpdate = true
            captured.updates = args[0] as Record<string, unknown>
          }
          if (prop === 'range') state.isList = true
          return chainFor(state)
        }
      },
    }
    return new Proxy({}, handler)
  }

  return { supabase: { from: vi.fn(() => chainFor({ isUpdate: false })) }, captured }
}

function patchRequest(body: Record<string, unknown>) {
  return createMockRequest(`/api/salary/employees/${EMP_1}`, { method: 'PATCH', body })
}

function deleteRequest() {
  return createMockRequest(`/api/salary/employees/${EMP_1}`, { method: 'DELETE' })
}

// The PostgREST error for employees_jamkning_dates_check (#2256), as
// observed against a real PostgREST: the constraint name is in `message`,
// `details` carries the failing row and must never reach the response.
const CHECK_CONSTRAINT_ERROR = {
  code: '23514',
  message: 'new row for relation "employees" violates check constraint "employees_jamkning_dates_check"',
  details: 'Failing row contains (...).',
  hint: null,
}

// What DELETE reads before it writes: the id plus the jämkning columns the
// refusal sentence is derived from. This one has no beslut.
const DELETE_READ_ROW = {
  id: EMP_1,
  first_name: 'Test',
  last_name: 'Testsson',
  is_active: true,
  jamkning_percentage: null,
  jamkning_valid_from: null,
  jamkning_valid_to: null,
}

describe('DELETE /api/salary/employees/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await DELETE(deleteRequest(), params)
    expect(response.status).toBe(401)
  })

  it('returns 403 for a viewer (no write permission)', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })

    const response = await DELETE(deleteRequest(), params)
    expect(response.status).toBe(403)
  })

  it('soft-deletes the employee (happy path)', async () => {
    enqueue({ data: DELETE_READ_ROW })
    enqueue({ data: { id: EMP_1 } })

    const response = await DELETE(deleteRequest(), params)
    const { status, body } = await parseJsonResponse<{ data: { id: string; is_active: boolean } }>(response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ id: EMP_1, is_active: false })
    // Soft delete only (BFL 7 kap retention): the write flips is_active and
    // touches nothing else, in particular not the jämkning columns.
    expect(findCall('employees', 'update')).toEqual([{ is_active: false }])
  })

  it('404 when no employee row matches (unknown id or another company), and nothing is written', async () => {
    enqueue({ data: null })

    const response = await DELETE(deleteRequest(), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect(body.error).toBe('Anställd hittades inte')
    expect(findCall('employees', 'update')).toBeUndefined()
  })

  it('400 with the jämkning sentence when the NOT VALID check refuses a legacy incomplete row (#2697)', async () => {
    // The row from the issue: a percentage and start date stored before
    // #2240, no end date. The constraint refuses ANY update of it, the
    // deactivation included. The user must be told what to complete, in the
    // validator's own words, not "not found" (the row exists) and not 500.
    enqueue({ data: { ...DELETE_READ_ROW, jamkning_percentage: 30, jamkning_valid_from: '2025-09-29', jamkning_valid_to: null } })
    enqueue({ data: null, error: CHECK_CONSTRAINT_ERROR })

    const response = await DELETE(deleteRequest(), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toBe(JAMKNING_END_REQUIRED)
    expect(JSON.stringify(body)).not.toContain('Failing row')
    expect(findCall('employees', 'update')).toEqual([{ is_active: false }])
  })

  it('500 through the generic mapper for any other write error, never 404', async () => {
    // A 23514 from some other CHECK on the table: the jämkning branch must
    // key on the constraint name, and the row does exist, so 404 is wrong.
    enqueue({ data: DELETE_READ_ROW })
    enqueue({
      data: null,
      error: { code: '23514', message: 'new row for relation "employees" violates check constraint "employees_tax_column_check"' },
    })

    const response = await DELETE(deleteRequest(), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(500)
    expect(body.error).not.toBe('Anställd hittades inte')
  })
})

describe('personnummer contract on /api/salary/employees/[id]', () => {
  let captured: { updates: Record<string, unknown> | null }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    const mock = employeeSupabase()
    captured = mock.captured
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('GET returns the mask under personnummer_masked and drops the ciphertext', async () => {
    const response = await GET(createMockRequest(`/api/salary/employees/${EMP_1}`), params)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(body.data.personnummer_masked).toBe('19020304-XXXX')
    // The writable key name must not carry the mask: a client that reads this
    // object and writes it back would otherwise send the mask to the encrypt path.
    expect('personnummer' in body.data).toBe(false)
    // personnummer_last4 must not ride along either: the mask is
    // YYYYMMDD-XXXX, so mask + last4 reassembles the full personnummer.
    expect('personnummer_last4' in body.data).toBe(false)
    // Neither the plaintext nor the stored ciphertext may leave the server.
    expect(JSON.stringify(body)).not.toContain(STORED_PNR)
    expect(JSON.stringify(body)).not.toContain(STORED_CIPHERTEXT)
  })

  it('PATCH without personnummer leaves the ciphertext and last4 untouched', async () => {
    const response = await PATCH(patchRequest({ first_name: 'Ny' }), params)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(captured.updates).toEqual({ first_name: 'Ny' })
    // Absent key means "identity unchanged": neither column may appear.
    expect(captured.updates).not.toHaveProperty('personnummer')
    expect(captured.updates).not.toHaveProperty('personnummer_last4')
    expect(body.data.personnummer_masked).toBe('19020304-XXXX')
    expect('personnummer' in body.data).toBe(false)
    expect('personnummer_last4' in body.data).toBe(false)
  })

  it('PATCH refuses a masked personnummer instead of encrypting the mask', async () => {
    const response = await PATCH(patchRequest({ personnummer: '19020304-XXXX' }), params)

    expect(response.status).toBe(400)
    expect(captured.updates).toBeNull()
  })

  it('PATCH refuses the personnummer of another employee, which the UNIQUE on the ciphertext cannot see', async () => {
    const colleague = { ...EXISTING_ROW, id: 'emp-2', personnummer: encryptPersonnummer(NEW_PNR) }
    const mock = employeeSupabase({ ...EXISTING_ROW }, null, [EXISTING_ROW, colleague])
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })

    const response = await PATCH(patchRequest({ personnummer: NEW_PNR, first_name: 'Ny' }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(409)
    expect(body.error).toBe('En anställd med det personnumret finns redan')
    expect(mock.captured.updates).toBeNull()
  })

  it('PATCH with the number the employee already has leaves the identity untouched', async () => {
    const mock = employeeSupabase({ ...EXISTING_ROW, personnummer: encryptPersonnummer(NEW_PNR), personnummer_last4: '0008' })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })

    const response = await PATCH(patchRequest({ personnummer: NEW_PNR, first_name: 'Ny' }), params)

    expect(response.status).toBe(200)
    expect(mock.captured.updates).toEqual({ first_name: 'Ny' })
  })

  it('PATCH stores a genuine new personnummer encrypted, never plaintext', async () => {
    const response = await PATCH(patchRequest({ personnummer: NEW_PNR }), params)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    const stored = captured.updates?.personnummer as string
    expect(stored).not.toBe(NEW_PNR)
    expect(decryptPersonnummer(stored)).toBe(NEW_PNR)
    expect(captured.updates?.personnummer_last4).toBe('0008')
    // The response echoes only the mask, under the read-only key. The updated
    // last4 is written to the row but must not appear in the response.
    expect(body.data.personnummer_masked).toBe('19000101-XXXX')
    expect('personnummer' in body.data).toBe(false)
    expect('personnummer_last4' in body.data).toBe(false)
    expect(JSON.stringify(body)).not.toContain(NEW_PNR)
    expect(JSON.stringify(body)).not.toContain('"0008"')
  })
})

/**
 * Jämkning (Skatteverket beslut om ändrad beräkning av skatteavdrag) on the
 * legacy PATCH route, which is the one the employee edit page calls. #1913:
 * the merged-state check mirrors the v1 route so a percentage without a
 * start date gets a 400 instead of being stored as a silently inert beslut,
 * while explicit nulls must survive to the UPDATE (null = clear the beslut).
 */
describe('jämkning on PATCH /api/salary/employees/[id]', () => {
  const JAMKNING_START_REQUIRED = 'Jämkningens startdatum måste anges när jämkningsprocent sätts'
  const JAMKNING_END_REQUIRED = 'Jämkningens slutdatum måste anges när jämkningsprocent sätts'
  const JAMKNING_ORDER = 'Jämkningens slutdatum måste vara efter startdatumet'

  function useRow(existing: Record<string, unknown>, updateError: { code: string; message: string } | null = null) {
    const mock = employeeSupabase(existing, updateError)
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })
    return mock.captured
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('400 when a percentage is set with an explicit null start date', async () => {
    const captured = useRow({ ...EXISTING_ROW, jamkning_percentage: null, jamkning_valid_from: null, jamkning_valid_to: null })

    const response = await PATCH(
      patchRequest({ jamkning_percentage: 20, jamkning_valid_from: null, jamkning_valid_to: null }),
      params,
    )
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain(JAMKNING_START_REQUIRED)
    expect(captured.updates).toBeNull()
  })

  it('400 when only the percentage is sent and the stored row has no start date (sparse patch)', async () => {
    const captured = useRow({ ...EXISTING_ROW, jamkning_percentage: null, jamkning_valid_from: null, jamkning_valid_to: null })

    const response = await PATCH(patchRequest({ jamkning_percentage: 20 }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain(JAMKNING_START_REQUIRED)
    expect(captured.updates).toBeNull()
  })

  it('400 when a percentage is set with a start date but no end date (#2058)', async () => {
    const captured = useRow({ ...EXISTING_ROW, jamkning_percentage: null, jamkning_valid_from: null, jamkning_valid_to: null })

    const response = await PATCH(
      patchRequest({ jamkning_percentage: 20, jamkning_valid_from: '2026-01-01', jamkning_valid_to: null }),
      params,
    )
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain(JAMKNING_END_REQUIRED)
    expect(captured.updates).toBeNull()
  })

  it('400 when the end date precedes the start date within the body', async () => {
    const captured = useRow({ ...EXISTING_ROW })

    const response = await PATCH(
      patchRequest({ jamkning_percentage: 20, jamkning_valid_from: '2026-06-01', jamkning_valid_to: '2026-01-31' }),
      params,
    )

    expect(response.status).toBe(400)
    expect(captured.updates).toBeNull()
  })

  it('400 when a new end date precedes the stored start date (merged ordering)', async () => {
    const captured = useRow({
      ...EXISTING_ROW,
      jamkning_percentage: 20,
      jamkning_valid_from: '2026-06-01',
      jamkning_valid_to: '2026-12-31',
    })

    const response = await PATCH(patchRequest({ jamkning_valid_to: '2026-01-31' }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain(JAMKNING_ORDER)
    expect(captured.updates).toBeNull()
  })

  it('200 and writes percentage + both dates (happy path)', async () => {
    const captured = useRow({ ...EXISTING_ROW, jamkning_percentage: null, jamkning_valid_from: null, jamkning_valid_to: null })

    const response = await PATCH(
      patchRequest({ jamkning_percentage: 20, jamkning_valid_from: '2026-01-01', jamkning_valid_to: '2026-12-31' }),
      params,
    )
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(captured.updates).toEqual({
      jamkning_percentage: 20,
      jamkning_valid_from: '2026-01-01',
      jamkning_valid_to: '2026-12-31',
    })
    expect(body.data.jamkning_percentage).toBe(20)
  })

  it('200 and clears a stored beslut with explicit nulls (nulls must survive, not be dropped)', async () => {
    const captured = useRow({
      ...EXISTING_ROW,
      jamkning_percentage: 20,
      jamkning_valid_from: '2026-01-01',
      jamkning_valid_to: '2026-12-31',
    })

    const response = await PATCH(
      patchRequest({ jamkning_percentage: null, jamkning_valid_from: null, jamkning_valid_to: null }),
      params,
    )
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(captured.updates).toEqual({
      jamkning_percentage: null,
      jamkning_valid_from: null,
      jamkning_valid_to: null,
    })
    expect(body.data.jamkning_percentage).toBeNull()
  })

  it('200 on an unrelated edit to a legacy row with inconsistent jamkning state (touched-gate)', async () => {
    const captured = useRow({ ...EXISTING_ROW, jamkning_percentage: 15, jamkning_valid_from: null, jamkning_valid_to: null })

    const response = await PATCH(patchRequest({ first_name: 'Ny' }), params)

    expect(response.status).toBe(200)
    expect(captured.updates).toEqual({ first_name: 'Ny' })
  })

  it('400 with the umbrella sentence when the CHECK constraint catches the race (#2256)', async () => {
    // The snapshot this handler validated against was empty, so nulling only
    // the end date is a no-op to the merged check... except another request
    // stored a complete beslut in between. The constraint is the only thing
    // that sees the real row: it must come back as a 400, not a 500, and the
    // merged row cannot explain it, so the umbrella sentence is used.
    const captured = useRow(
      { ...EXISTING_ROW, jamkning_percentage: null, jamkning_valid_from: null, jamkning_valid_to: null },
      CHECK_CONSTRAINT_ERROR,
    )

    const response = await PATCH(patchRequest({ jamkning_valid_to: null }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toBe(JAMKNING_ROW_INCOMPLETE)
    expect(JSON.stringify(body)).not.toContain('Failing row')
    expect(captured.updates).toEqual({ jamkning_valid_to: null })
  })

  it('400 naming the missing date when a legacy incomplete row is edited in an unrelated column (NOT VALID trade-off)', async () => {
    // The route lets the unrelated edit through (touched gate), the
    // constraint refuses the row on its next UPDATE: the user is told exactly
    // what to complete, with the validator's own sentence.
    const captured = useRow(
      { ...EXISTING_ROW, jamkning_percentage: 15, jamkning_valid_from: '2026-01-01', jamkning_valid_to: null },
      CHECK_CONSTRAINT_ERROR,
    )

    const response = await PATCH(patchRequest({ first_name: 'Ny' }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toBe(JAMKNING_END_REQUIRED)
    expect(captured.updates).toEqual({ first_name: 'Ny' })
  })

  it('500 through the generic mapper for any other database error on the update', async () => {
    useRow(
      { ...EXISTING_ROW, jamkning_percentage: null, jamkning_valid_from: null, jamkning_valid_to: null },
      { code: '23514', message: 'new row for relation "employees" violates check constraint "employees_tax_column_check"' },
    )

    const response = await PATCH(patchRequest({ first_name: 'Ny' }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(500)
    expect(body.error).not.toContain('JAMKNING')
  })
})

/**
 * The update contract on the route the edit page calls (#3008): an explicit
 * null clears a nullable column, an absent key leaves it unchanged. Before,
 * the schema refused null and the form dropped emptied fields, so an emptied
 * slutdatum came back after save.
 */
describe('clearing optional fields on PATCH /api/salary/employees/[id] (#3008)', () => {
  const ENDED_ROW = {
    ...EXISTING_ROW,
    employment_start: '2024-01-15',
    employment_end: '2026-06-30',
    email: 'anna@example.test',
    clearing_number: '6000',
    bank_account_number: '12345678',
    vaxa_stod_eligible: false,
    vaxa_stod_start: null,
  }

  function useRow(existing: Record<string, unknown> | null) {
    const mock = employeeSupabase(existing as Record<string, unknown>)
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })
    return mock.captured
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('401 when unauthenticated, and nothing is written', async () => {
    const captured = useRow({ ...ENDED_ROW })
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await PATCH(patchRequest({ employment_end: null }), params)

    expect(response.status).toBe(401)
    expect(captured.updates).toBeNull()
  })

  it('200 and writes null when the slutdatum is cleared: the employment is ongoing again', async () => {
    const captured = useRow({ ...ENDED_ROW })

    const response = await PATCH(patchRequest({ employment_end: null }), params)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    // Only the cleared key reaches the UPDATE: absent keys stay untouched.
    expect(captured.updates).toEqual({ employment_end: null })
    expect(body.data.employment_end).toBeNull()
  })

  it('200 and clears contact fields and both bank fields together', async () => {
    const captured = useRow({ ...ENDED_ROW })

    const response = await PATCH(
      patchRequest({ email: null, phone: null, clearing_number: null, bank_account_number: null }),
      params,
    )

    expect(response.status).toBe(200)
    expect(captured.updates).toEqual({ email: null, phone: null, clearing_number: null, bank_account_number: null })
  })

  it('400 for a malformed date, and nothing is written', async () => {
    const captured = useRow({ ...ENDED_ROW })

    const response = await PATCH(patchRequest({ employment_end: '30-06-2026' }), params)

    expect(response.status).toBe(400)
    expect(captured.updates).toBeNull()
  })

  it('400 for null on a NOT NULL column (employment_start cannot be cleared)', async () => {
    const captured = useRow({ ...ENDED_ROW })

    const response = await PATCH(patchRequest({ employment_start: null }), params)

    expect(response.status).toBe(400)
    expect(captured.updates).toBeNull()
  })

  it('400 when clearing the monthly salary of a monthly employee (merged row)', async () => {
    const captured = useRow({ ...ENDED_ROW })

    const response = await PATCH(patchRequest({ monthly_salary: null }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('Månadslön krävs')
    expect(captured.updates).toBeNull()
  })

  it('400 when clearing the Växa-stöd start while the stored flag stays on', async () => {
    const captured = useRow({ ...ENDED_ROW, vaxa_stod_eligible: true, vaxa_stod_start: '2026-01-01' })

    const response = await PATCH(patchRequest({ vaxa_stod_start: null }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('Växa-stöd')
    expect(captured.updates).toBeNull()
  })

  it('400 when clearing only one of the bank fields (both-or-neither)', async () => {
    const captured = useRow({ ...ENDED_ROW })

    const response = await PATCH(patchRequest({ bank_account_number: null }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('Kontonummer krävs')
    expect(captured.updates).toBeNull()
  })

  it('404 when no employee row matches, and nothing is written', async () => {
    const captured = useRow(null)

    const response = await PATCH(patchRequest({ employment_end: null }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect(body.error).toBe('Anställd hittades inte')
    expect(captured.updates).toBeNull()
  })
})

/**
 * is_active on the route the employee page calls (crm#1133). The key was
 * missing from UpdateEmployeeSchema, so a PATCH carrying it answered 200 with
 * the employee unchanged and "Inaktivera" had no way back. true reactivates;
 * false is the same single-column write DELETE makes.
 */
describe('is_active on PATCH /api/salary/employees/[id] (crm#1133)', () => {
  const INACTIVE_ROW = { ...EXISTING_ROW, is_active: false }
  const ACTIVE_ROW = { ...EXISTING_ROW, is_active: true }

  function useRow(existing: Record<string, unknown>, updateError: { code: string; message: string } | null = null) {
    const mock = employeeSupabase(existing, updateError)
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })
    return mock.captured
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('200 and writes is_active true, and nothing else, on an inactive employee', async () => {
    const captured = useRow({ ...INACTIVE_ROW })

    const response = await PATCH(patchRequest({ is_active: true }), params)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(captured.updates).toEqual({ is_active: true })
    expect(body.data.is_active).toBe(true)
    // The write response keeps the personnummer contract of every other PATCH.
    expect(body.data.personnummer_masked).toBe('19020304-XXXX')
    expect('personnummer' in body.data).toBe(false)
  })

  it('200 and writes is_active false: the write DELETE makes, through PATCH', async () => {
    const captured = useRow({ ...ACTIVE_ROW })

    const response = await PATCH(patchRequest({ is_active: false }), params)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(captured.updates).toEqual({ is_active: false })
    expect(body.data.is_active).toBe(false)
  })

  it('writes the flag together with another field in the same PATCH', async () => {
    const captured = useRow({ ...INACTIVE_ROW })

    const response = await PATCH(patchRequest({ is_active: true, phone: '0700000000' }), params)

    expect(response.status).toBe(200)
    expect(captured.updates).toEqual({ is_active: true, phone: '0700000000' })
  })

  it('leaves the flag out of the write when the PATCH does not name it', async () => {
    const captured = useRow({ ...INACTIVE_ROW })

    const response = await PATCH(patchRequest({ phone: '0700000000' }), params)

    expect(response.status).toBe(200)
    expect(captured.updates).toEqual({ phone: '0700000000' })
  })

  it('400 for a value that is not a boolean (null, a string), and nothing is written', async () => {
    const captured = useRow({ ...INACTIVE_ROW })

    expect((await PATCH(patchRequest({ is_active: null }), params)).status).toBe(400)
    expect((await PATCH(patchRequest({ is_active: 'true' }), params)).status).toBe(400)
    expect(captured.updates).toBeNull()
  })

  it('403 for a viewer, and nothing is written', async () => {
    const captured = useRow({ ...INACTIVE_ROW })
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })

    const response = await PATCH(patchRequest({ is_active: true }), params)

    expect(response.status).toBe(403)
    expect(captured.updates).toBeNull()
  })

  it('404 when no employee row matches, and nothing is written', async () => {
    const captured = useRow(null as unknown as Record<string, unknown>)

    const response = await PATCH(patchRequest({ is_active: true }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect(body.error).toBe('Anställd hittades inte')
    expect(captured.updates).toBeNull()
  })

  it('400 with the jämkning sentence when the NOT VALID check refuses to reactivate a legacy incomplete row', async () => {
    // employees_jamkning_dates_check is checked on the row's next UPDATE,
    // whatever column it names, the reactivation included: the user is told
    // what to complete, never "not found" and never a 500.
    const captured = useRow(
      { ...INACTIVE_ROW, jamkning_percentage: 15, jamkning_valid_from: '2026-01-01', jamkning_valid_to: null },
      CHECK_CONSTRAINT_ERROR,
    )

    const response = await PATCH(patchRequest({ is_active: true }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toBe(JAMKNING_END_REQUIRED)
    expect(captured.updates).toEqual({ is_active: true })
  })
})

describe('förhöjt skatteavdrag on PATCH /api/salary/employees/[id]', () => {
  function useRow(existing: Record<string, unknown> | null, updateError: { code: string; message: string } | null = null) {
    const mock = employeeSupabase(existing as Record<string, unknown>, updateError)
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })
    return mock.captured
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await PATCH(patchRequest({ extra_tax_percentage: 45 }), params)
    expect(response.status).toBe(401)
  })

  it.each([
    ['both forms at once', { extra_tax_amount: 500, extra_tax_percentage: 45 }],
    ['fractional kronor', { extra_tax_amount: 500.5 }],
    ['101 %', { extra_tax_percentage: 101 }],
    ['0 %', { extra_tax_percentage: 0 }],
    ['a third decimal', { extra_tax_percentage: 33.333 }],
  ])('400 for %s, and nothing is written', async (_name, body) => {
    const captured = useRow({ ...EXISTING_ROW, extra_tax_amount: null, extra_tax_percentage: null })

    const response = await PATCH(patchRequest(body), params)

    expect(response.status).toBe(400)
    expect(captured.updates).toBeNull()
  })

  it('400 when one form is sent while the other is stored (merged row)', async () => {
    const captured = useRow({ ...EXISTING_ROW, extra_tax_amount: 500, extra_tax_percentage: null })

    const response = await PATCH(patchRequest({ extra_tax_percentage: 45 }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toBe(EXTRA_TAX_ONE_FORM)
    expect(captured.updates).toBeNull()
  })

  it('400 with the same sentence when the CHECK constraint catches a concurrent edit', async () => {
    const captured = useRow(
      { ...EXISTING_ROW, extra_tax_amount: null, extra_tax_percentage: null },
      {
        code: '23514',
        message: 'new row for relation "employees" violates check constraint "employees_extra_tax_one_form_check"',
      },
    )

    const response = await PATCH(patchRequest({ extra_tax_percentage: 45 }), params)
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toBe(EXTRA_TAX_ONE_FORM)
    expect(captured.updates).toEqual({ extra_tax_percentage: 45 })
  })

  it('404 when the employee does not exist', async () => {
    const captured = useRow(null)

    const response = await PATCH(patchRequest({ extra_tax_percentage: 45 }), params)

    expect(response.status).toBe(404)
    expect(captured.updates).toBeNull()
  })

  it('200 and switches the form in one PATCH (happy path)', async () => {
    const captured = useRow({ ...EXISTING_ROW, extra_tax_amount: 500, extra_tax_percentage: null })

    const response = await PATCH(patchRequest({ extra_tax_amount: null, extra_tax_percentage: 45 }), params)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(captured.updates).toEqual({ extra_tax_amount: null, extra_tax_percentage: 45 })
    expect(body.data.extra_tax_percentage).toBe(45)
    expect(body.data.extra_tax_amount).toBeNull()
  })
})

/**
 * Personalkategori on the route the employee page calls: the wage series the
 * booking resolves (arbetare 70xx, tjänsteman 72xx). NOT NULL with no clear.
 */
describe('personnel_category on PATCH /api/salary/employees/[id]', () => {
  function useRow(existing: Record<string, unknown> | null) {
    const mock = employeeSupabase(existing as Record<string, unknown>)
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase })
    return mock.captured
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('401 when unauthenticated, and nothing is written', async () => {
    const captured = useRow({ ...EXISTING_ROW })
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await PATCH(patchRequest({ personnel_category: 'arbetare' }), params)

    expect(response.status).toBe(401)
    expect(captured.updates).toBeNull()
  })

  it('200 and writes only the category', async () => {
    const captured = useRow({ ...EXISTING_ROW, personnel_category: 'tjansteman' })

    const response = await PATCH(patchRequest({ personnel_category: 'arbetare' }), params)
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    expect(captured.updates).toEqual({ personnel_category: 'arbetare' })
    expect(body.data.personnel_category).toBe('arbetare')
  })

  it('400 for an unknown category, and nothing is written', async () => {
    const captured = useRow({ ...EXISTING_ROW })

    const response = await PATCH(patchRequest({ personnel_category: 'kollektiv' }), params)

    expect(response.status).toBe(400)
    expect(captured.updates).toBeNull()
  })

  it('400 for null (NOT NULL column), and nothing is written', async () => {
    const captured = useRow({ ...EXISTING_ROW })

    const response = await PATCH(patchRequest({ personnel_category: null }), params)

    expect(response.status).toBe(400)
    expect(captured.updates).toBeNull()
  })

  it('404 when no employee row matches, and nothing is written', async () => {
    const captured = useRow(null)

    const response = await PATCH(patchRequest({ personnel_category: 'arbetare' }), params)

    expect(response.status).toBe(404)
    expect(captured.updates).toBeNull()
  })
})
