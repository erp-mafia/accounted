/**
 * Safety tests for the Skatteverket MCP tools (PR5).
 *
 * Five tools wrap the skatteverket extension lib: two read tools hit SKV live
 * (validate, status) and two submit tools stage high-risk ops whose commit
 * dispatches into the extension (covered separately in
 * lib/pending-operations/__tests__/skatteverket-executors.test.ts). The
 * cross-extension lib modules are mocked so no real SKV call is made.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { TOOL_SCOPE_MAP, findStageApproveConflict } from '@/lib/auth/api-keys'

const mockSkvRequest = vi.fn()
vi.mock('@/extensions/general/skatteverket/lib/api-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, skvRequest: (...a: unknown[]) => mockSkvRequest(...a) }
})

const mockBuildMomsuppgift = vi.fn()
const mockResolveArbetsgivare = vi.fn()
// resolveRedovisningsperiod stays REAL: the status tests below exercise the
// fiscal_periods lookup behind it against the queued supabase double.
vi.mock('@/extensions/general/skatteverket/lib/declaration-prep', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    buildMomsuppgift: (...a: unknown[]) => mockBuildMomsuppgift(...a),
    resolveArbetsgivare: (...a: unknown[]) => mockResolveArbetsgivare(...a),
  }
})

// gnubok_vat_declaration_status is the shared read service's door: the
// service itself (company-scoped auth, räkenskapsår resolution, upstream
// errors) is covered in skatteverket/__tests__/declaration-status.test.ts.
const mockFetchVatDeclarationStatus = vi.fn()
vi.mock('@/extensions/general/skatteverket/lib/declaration-status', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, fetchVatDeclarationStatus: (...a: unknown[]) => mockFetchVatDeclarationStatus(...a) }
})

const mockKvittenser = vi.fn()
vi.mock('@/extensions/general/skatteverket/lib/agi-client', () => ({
  agiGetKvittenser: (...a: unknown[]) => mockKvittenser(...a),
}))

// The token pick behind gnubok_agi_status runs for real (the tests that pin
// which member's token serves the read drive it through skatteverket_tokens);
// only the run-scoping tests, whose queued double holds no token rows, stub it.
const mockResolveUserReadAuth = vi.fn()
vi.mock('@/extensions/general/skatteverket/lib/resolve-auth', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, resolveUserReadAuth: (...a: unknown[]) => mockResolveUserReadAuth(...a) }
})

// Audit writes are exercised in the extension; mock them out here so the test
// supabase queue only has to account for staging reads.
vi.mock('@/extensions/general/skatteverket/lib/audit', () => ({
  writeSkatteverketAudit: vi.fn(),
}))

// The completeness verdict runs for real over the declaration buildMomsuppgift
// returns; only its per-verifikat ledger scan is stubbed.
vi.mock('@/lib/reports/rc-basis-gaps', () => ({ findRcBasisGaps: vi.fn(async () => []) }))

// The filing readiness reads on the service role whichever client the tool
// gets (skv-connection-health.ts), as on MCP: the tests hand it the same rows.
let serviceDb: unknown = null
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return { ...actual, createServiceClientNoCookies: () => serviceDb }
})

import { tools } from '../server'
import { getSkvConnectionHealth } from '../skv-connection-health'
import { toToolError } from '../tool-result'
import { withSIEExternalReport } from '@/lib/import/sie-period-read'
import { SkatteverketAuthError, asSkvUnavailable } from '@/extensions/general/skatteverket/lib/api-client'
import { NO_ANSWER } from '@/extensions/general/skatteverket/__tests__/skv-no-answer-fixture'
import {
  COMPLETE_VAT_DECLARATION,
  INCOMPLETE_VAT_DECLARATION,
} from '@/extensions/general/skatteverket/__tests__/vat-declaration-fixture'

const validate = tools.find((t) => t.name === 'gnubok_vat_declaration_validate')!
const vatSubmit = tools.find((t) => t.name === 'gnubok_vat_declaration_submit')!
const vatStatus = tools.find((t) => t.name === 'gnubok_vat_declaration_status')!
const agiSubmit = tools.find((t) => t.name === 'gnubok_agi_submit')!
const agiStatus = tools.find((t) => t.name === 'gnubok_agi_status')!

const ALL = [validate, vatSubmit, vatStatus, agiSubmit, agiStatus]

const realResolveAuth = await vi.importActual<typeof import('@/extensions/general/skatteverket/lib/resolve-auth')>(
  '@/extensions/general/skatteverket/lib/resolve-auth',
)

/** company_members for token rows whose owners are all still members of company-1. */
const membersOf = (tokens: unknown[]) => ({
  data: (tokens as Array<{ user_id: string }>).map((token) => ({ company_id: 'company-1', user_id: token.user_id })),
})

let prevEnv: string | undefined
beforeEach(() => {
  vi.clearAllMocks()
  serviceDb = null
  mockResolveUserReadAuth.mockImplementation(realResolveAuth.resolveUserReadAuth as (...a: unknown[]) => unknown)
  prevEnv = process.env.SKATTEVERKET_ENABLED
  process.env.SKATTEVERKET_ENABLED = 'true'
})
afterEach(() => {
  if (prevEnv === undefined) delete process.env.SKATTEVERKET_ENABLED
  else process.env.SKATTEVERKET_ENABLED = prevEnv
})

describe('Skatteverket tools: catalog', () => {
  it('registers all five tools', () => {
    expect(ALL.every(Boolean)).toBe(true)
  })

  it('has Title Case titles with the Swedish law term inline', () => {
    expect(validate.title).toBe('Validate VAT Declaration (Momsdeklaration)')
    expect(vatSubmit.title).toBe('Submit VAT Declaration (Momsdeklaration)')
    expect(agiSubmit.title).toBe('Submit AGI Declaration (Arbetsgivardeklaration)')
  })

  it('all are openWorldHint (external system); reads are read-only, submits are not', () => {
    for (const t of ALL) expect(t.annotations.openWorldHint).toBe(true)
    expect(validate.annotations.readOnlyHint).toBe(true)
    expect(vatStatus.annotations.readOnlyHint).toBe(true)
    expect(agiStatus.annotations.readOnlyHint).toBe(true)
    expect(vatSubmit.annotations.readOnlyHint).toBe(false)
    expect(agiSubmit.annotations.readOnlyHint).toBe(false)
  })
})

describe('Skatteverket tools: EXTENSION_DISABLED gate', () => {
  it('every tool throws EXTENSION_DISABLED with the env off, making zero SKV calls', async () => {
    delete process.env.SKATTEVERKET_ENABLED
    const { supabase } = createQueuedMockSupabase()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    for (const t of ALL) {
      const args = t.name.includes('agi') ? { salary_run_id: 'sr-1' } : { period_type: 'monthly', year: 2025, period: 3 }
      let thrown: unknown
      try {
        await t.execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      } catch (err) {
        thrown = err
      }
      expect((thrown as Error & { code?: string })?.code, t.name).toBe('EXTENSION_DISABLED')
    }
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(mockKvittenser).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
})

describe('VAT tools: period arguments are checked before Skatteverket is called', () => {
  // tools/call enforces neither `required` nor the period_type enum, and the
  // handlers used to cast whatever arrived: a call without `year` reached
  // Skatteverket as redovisningsperiod "undefinedundefined" (7 requests from
  // 6 companies, each answered 400 and handed back as UNKNOWN_ERROR).
  const BAD_ARGS: Record<string, unknown>[] = [
    {},
    { period_type: 'monthly' },
    { period_type: 'monthly', year: 2026 },
    { period_type: 'quarterly', year: 2026, period: 5 },
    { period_type: 'weekly', year: 2026, period: 1 },
    { period_type: 'monthly', year: 'twenty', period: 3 },
  ]

  for (const tool of [validate, vatSubmit, vatStatus]) {
    it(`${tool.name} answers VALIDATION_ERROR with a working example and makes no SKV call`, async () => {
      for (const args of BAD_ARGS) {
        const { supabase } = createQueuedMockSupabase()
        let thrown: unknown
        try {
          await tool.execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
        } catch (err) {
          thrown = err
        }
        const err = thrown as Error & { code?: string }
        expect(err?.code, JSON.stringify(args)).toBe('VALIDATION_ERROR')
        expect(err.message).toContain('A working call looks like')
      }
      expect(mockSkvRequest).not.toHaveBeenCalled()
      expect(mockBuildMomsuppgift).not.toHaveBeenCalled()
    })
  }

  it('accepts yearly without a period number: helårsmoms has one period per year', async () => {
    mockFetchVatDeclarationStatus.mockResolvedValue({
      ok: true, redovisare: '165560000000', redovisningsperiod: '202612', submitted: null, decided: null,
    })
    const { supabase } = createQueuedMockSupabase()
    await vatStatus.execute(
      { period_type: 'yearly', year: 2026 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )
    expect(mockFetchVatDeclarationStatus).toHaveBeenCalledWith(
      supabase, 'user-1', 'company-1', { periodType: 'yearly', year: 2026, period: 1, state: 'both' },
    )
  })
})

describe('gnubok_vat_declaration_validate', () => {
  it('maps a SkatteverketAuthError(NOT_CONNECTED) to SKATTEVERKET_NOT_CONNECTED', async () => {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202503', momsuppgift: {}, declaration: COMPLETE_VAT_DECLARATION })
    mockSkvRequest.mockRejectedValue(new SkatteverketAuthError('ingen anslutning', 'NOT_CONNECTED'))
    const { supabase } = createQueuedMockSupabase()
    let thrown: unknown
    try {
      await validate.execute({ period_type: 'monthly', year: 2025, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
    } catch (err) {
      thrown = err
    }
    expect((thrown as Error & { code?: string })?.code).toBe('SKATTEVERKET_NOT_CONNECTED')
  })

  it('happy path returns kontrollresultat', async () => {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202503', momsuppgift: { summaMoms: 100 }, declaration: COMPLETE_VAT_DECLARATION })
    mockSkvRequest.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: 'OK', resultat: [] }) })
    const { supabase } = createQueuedMockSupabase()
    const result = (await validate.execute(
      { period_type: 'monthly', year: 2025, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as { kontrollresultat: { status: string }; redovisningsperiod: string }
    expect(result.kontrollresultat.status).toBe('OK')
    expect(result.redovisningsperiod).toBe('202503')
    // Only /kontrollera was called: nothing was saved at SKV.
    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
    expect(mockSkvRequest.mock.calls[0][4]).toMatch(/^\/kontrollera\//)
    // The transport audits the call under the tool's existing label.
    expect(mockSkvRequest.mock.calls[0][5]).toEqual({
      endpoint: 'kontrollera', agRegistreradId: '165560000000', redovisningsperiod: '202503',
    })
  })
})

// crm#1866: a /kontrollera Skatteverket refused was thrown as a bare Error
// holding the status and the body's JSON, which reached the agent as
// UNKNOWN_ERROR ("Något gick fel. Försök igen.").
describe('VAT filing tools: a /kontrollera call Skatteverket refuses', () => {
  const refusedWithoutReason = () => ({
    ok: false,
    status: 400,
    text: async () => JSON.stringify({ kod: 400, meddelandeTillAnvandare: null, meddelandeTillUtvecklare: null }),
  })

  beforeEach(() => {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202609', momsuppgift: {}, declaration: COMPLETE_VAT_DECLARATION })
  })

  it.each([
    ['gnubok_vat_declaration_validate', () => validate],
    ['gnubok_vat_declaration_submit', () => vatSubmit],
  ])('%s answers SKATTEVERKET_API_ERROR with what Skatteverket said', async (toolName, tool) => {
    mockSkvRequest.mockResolvedValue(refusedWithoutReason())
    const { supabase } = createQueuedMockSupabase()

    const thrown = await tool()
      .execute({ period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Error & { code?: string })

    expect(thrown?.code).toBe('SKATTEVERKET_API_ERROR')
    const envelope = toToolError(thrown!, { toolName }).error
    expect(envelope.code).toBe('SKATTEVERKET_API_ERROR')
    expect(envelope.message_en).toContain('Skatteverket tog inte emot deklarationen för kontroll och angav ingen orsak (svarskod 400).')
    expect(envelope.message_en).not.toContain('{')
    // Nothing was staged or written: only the one read went out.
    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
  })

  it('names the box of a field the gateway refuses', async () => {
    mockSkvRequest.mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ message: '/momsuppgift/summaMoms expected type: Number, found: String' }),
    })
    const { supabase } = createQueuedMockSupabase()

    const thrown = await validate
      .execute({ period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Error)

    expect(thrown?.message).toContain('Skatteverkets svar: "/momsuppgift/summaMoms expected type: Number, found: String".')
    expect(thrown?.message).toContain('Det gäller ruta 49 (Moms att betala eller få tillbaka).')
  })
})

describe('VAT filing tools on the caller\'s own session (crm#1263)', () => {
  // The case: member A connected with BankID minutes earlier, so the briefing
  // said active; member B's agent (OAuth key owned by B) called validate and
  // submit, which run on B's own session, flagged needs_reconsent weeks ago.
  // Both answered a bare "Sessionen har gått ut" and the agent had nowhere to go.
  const minutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString()
  const ROWS = [
    { user_id: 'user-2', status: 'active', created_at: minutes(-3), expires_at: minutes(57), refresh_count: 0, refresh_token: 'c' },
    { user_id: 'user-1', status: 'needs_reconsent', created_at: minutes(-38_000), expires_at: minutes(-37_940), refresh_count: 2, refresh_token: 'c' },
  ]
  const sessionExpired = () => new SkatteverketAuthError('Sessionen har gått ut. Logga in med BankID igen.', 'SESSION_EXPIRED')
  const clientWith = (rows: unknown[]) => {
    const db = createTableMockSupabase({
      skatteverket_tokens: { data: rows },
      company_members: membersOf(rows),
      profiles: { data: { full_name: 'Anna Admin' } },
    })
    serviceDb = db.supabase
    return db
  }
  type Refusal = Error & { code?: string; remediation?: { tool?: string } }

  beforeEach(() => {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202609', momsuppgift: {}, declaration: COMPLETE_VAT_DECLARATION })
  })

  it('validate names the member whose session is live and sends the caller to connect their own', async () => {
    mockSkvRequest.mockRejectedValue(sessionExpired())
    const { supabase } = clientWith(ROWS)
    const thrown = await validate
      .execute({ period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Refusal)

    expect(thrown?.code).toBe('SKATTEVERKET_NOT_CONNECTED')
    expect(thrown?.message).toContain('Your own Skatteverket BankID login for this company has expired')
    expect(thrown?.message).toContain('Anna Admin')
    expect(thrown?.remediation?.tool).toBe('gnubok_connect_skatteverket')
    // Still the caller's own session: the member's is never borrowed.
    expect(mockSkvRequest.mock.calls[0][1]).toBe('user-1')

    const envelope = toToolError(thrown!, { toolName: 'gnubok_vat_declaration_validate' }).error
    expect(envelope).toMatchObject({
      code: 'SKATTEVERKET_NOT_CONNECTED',
      retryable: false,
      remediation: { tool: 'gnubok_connect_skatteverket' },
    })
    expect(envelope.message_en).toContain('Anna Admin')
  })

  it('the briefing and the refusal tell the same story from the same rows', async () => {
    mockSkvRequest.mockRejectedValue(sessionExpired())
    const { supabase } = clientWith(ROWS)
    const health = await getSkvConnectionHealth(supabase as never, 'company-1', 'user-1')
    const thrown = await validate
      .execute({ period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Refusal)

    expect(health).toMatchObject({ status: 'active', source: 'user', filing: { ready: false, own_session: 'expired' } })
    expect(thrown?.message).toBe(health?.filing?.message)
  })

  it('submit refuses at stage time with the same answer and stages nothing', async () => {
    mockSkvRequest.mockRejectedValue(sessionExpired())
    const { supabase, findCalls } = clientWith(ROWS)
    const thrown = await vatSubmit
      .execute({ period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Refusal)

    expect(thrown?.code).toBe('SKATTEVERKET_NOT_CONNECTED')
    expect(thrown?.message).toContain('Anna Admin')
    expect(thrown?.remediation?.tool).toBe('gnubok_connect_skatteverket')
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })

  it('a caller whose own session is live keeps the original Skatteverket answer', async () => {
    // e.g. a scope refusal on a live row: reconnecting is the fix, but the
    // readiness message ("you have no session") would be false.
    mockSkvRequest.mockRejectedValue(new SkatteverketAuthError('Anslutningen saknar scope.', 'MISSING_SCOPE'))
    const { supabase } = clientWith([
      { user_id: 'user-1', status: 'active', created_at: minutes(-5), expires_at: minutes(55), refresh_count: 0, refresh_token: 'c' },
    ])
    const thrown = await validate
      .execute({ period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Refusal)
    expect(thrown?.code).toBe('SKATTEVERKET_NOT_CONNECTED')
    expect(thrown?.message).toBe('Anslutningen saknar scope.')
  })

  it('other Skatteverket failures pass through without a token lookup', async () => {
    mockSkvRequest.mockRejectedValue(new SkatteverketAuthError('Ingen behörighet.', 'BEHORIGHET_SAKNAS'))
    const { supabase, findCall } = clientWith(ROWS)
    const thrown = await validate
      .execute({ period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Refusal)
    expect(thrown?.code).toBe('SKATTEVERKET_ACCESS_DENIED')
    expect(findCall('skatteverket_tokens', 'select')).toBeUndefined()
  })
})

describe('gnubok_vat_declaration_submit', () => {
  it('validates via /kontrollera then stages: never touches /utkast', async () => {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202503', momsuppgift: { summaMoms: 100 }, declaration: COMPLETE_VAT_DECLARATION })
    mockSkvRequest.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: 'OK' }) })
    const { supabase, enqueue } = createQueuedMockSupabase()
    // The company's own cadence first; then the lock offer and
    // stagePendingOperation each read how the books stand on the last day
    // (company_settings + fiscal_periods); then the insert.
    enqueue({ data: { moms_period: 'monthly' } })
    for (let read = 0; read < 4; read++) enqueue({ data: null })
    enqueue({ data: { id: 'op-1' }, error: null })

    const result = (await vatSubmit.execute(
      { period_type: 'monthly', year: 2025, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as { staged: boolean; risk_level: string; preview: { commit_action: string } }

    expect(result.staged).toBe(true)
    expect(result.risk_level).toBe('high')
    expect(result.preview.commit_action).toMatch(/signering/i)
    // What the approval card states: the days and the form's own rows.
    expect(result.preview).toMatchObject({
      period_start: '2026-06-01',
      period_end: '2026-06-30',
      filing_rows: [{ ruta: '05', amount: 600 }, { ruta: '10', amount: 150 }, { ruta: '48', amount: 0 }, { ruta: '49', label: 'Moms att betala', amount: 150, isNet: true }],
    })
    // Exactly one SKV call (the stage-time /kontrollera); no /utkast.
    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
    expect(mockSkvRequest.mock.calls[0][4]).toMatch(/^\/kontrollera\//)
  })
})

// Filing freezes nothing, and almost no company had set the lock date: the
// tools that record or report a filing hand the agent the offer to lock the
// books through the period's last day, while that day is open. The lock is
// the existing staged, high-risk gnubok_update_bookkeeping_lock.
describe('VAT filing tools: the offer to lock the books through the filed period', () => {
  const MARCH = { period_type: 'monthly', year: 2025, period: 3 }
  const YEAR_2024 = { id: 'fy-2024', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: true, locked_at: null }
  const OPEN_YEAR = { id: 'fy-2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: null }

  function stageSubmit(lockedThrough: string | null) {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202503', momsuppgift: { summaMoms: 100 }, declaration: COMPLETE_VAT_DECLARATION })
    mockSkvRequest.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: 'OK' }) })
    const { supabase, enqueue } = createQueuedMockSupabase()
    // The company's own cadence ...
    enqueue({ data: { moms_period: 'monthly' } })
    // ... then the offer reads the lock date and the company's räkenskapsår ...
    enqueue({ data: { bookkeeping_locked_through: lockedThrough } })
    enqueue({ data: [YEAR_2024, OPEN_YEAR] })
    // ... and stagePendingOperation the status of the same day, for period_status.
    enqueue({ data: { bookkeeping_locked_through: lockedThrough } })
    enqueue({ data: OPEN_YEAR })
    enqueue({ data: { id: 'op-1' }, error: null })
    return vatSubmit.execute(MARCH, 'company-1', 'user-1', supabase as never, { type: 'api_key' }) as Promise<{
      next: { description: string; tool: string; args: Record<string, unknown> }
      period_status: { status: string }
    }>
  }

  function readStatus(answer: { submitted: unknown; decided: unknown }, reads: Array<{ data: unknown }>) {
    mockFetchVatDeclarationStatus.mockResolvedValue({ ok: true, redovisare: '165560000000', redovisningsperiod: '202503', ...answer })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    for (const read of reads) enqueue(read)
    return vatStatus
      .execute(MARCH, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then((result) => ({ result: result as { next?: { description: string; tool: string; args: Record<string, unknown> } }, findCalls }))
  }

  it('submit: the follow-up still leads to the status poll, and says to offer the lock once it is filed', async () => {
    const result = await stageSubmit('2025-02-28')

    expect(result.next.tool).toBe('gnubok_vat_declaration_status')
    expect(result.next.args).toMatchObject(MARCH)
    expect(result.next.description).toMatch(/^After approval, sign in Skatteverket via the returned BankID link, then poll gnubok_vat_declaration_status\./)
    expect(result.next.description).toContain('Once the declaration is filed, ask the user whether to lock the books through 2025-03-31')
    expect(result.next.description).toContain('gnubok_update_bookkeeping_lock')
    expect(result.period_status.status).toBe('open')
  })

  it('submit: says nothing about a lock when the books are already locked through the last day', async () => {
    const result = await stageSubmit('2025-03-31')

    expect(result.next.description).toBe(
      'After approval, sign in Skatteverket via the returned BankID link, then poll gnubok_vat_declaration_status.',
    )
    expect(result.period_status.status).toBe('locked')
  })

  it('status: a declaration on file with the last day open offers the existing lock tool, asking first', async () => {
    const { result } = await readStatus(
      { submitted: [{ kvittensnummer: 'K1' }], decided: null },
      [{ data: { bookkeeping_locked_through: null } }, { data: [YEAR_2024, OPEN_YEAR] }],
    )

    expect(result.next?.description).not.toContain('bokslut')
    expect(result.next).toEqual({
      description: expect.stringContaining('The declaration is filed: ask the user whether to lock the books through 2025-03-31'),
      tool: 'gnubok_update_bookkeeping_lock',
      args: { bookkeeping_locked_through: '2025-03-31' },
    })
    expect(result.next?.description).toMatch(/Only on a yes, stage gnubok_update_bookkeeping_lock; it is high risk and the user approves it\.$/)
  })

  it.each([
    ['the lock date is the last day', '2025-03-31', OPEN_YEAR],
    ['the lock date lies past the period', '2025-06-30', OPEN_YEAR],
    ['the räkenskapsår is closed', null, { ...OPEN_YEAR, is_closed: true }],
    ['the räkenskapsår is locked', null, { ...OPEN_YEAR, locked_at: '2025-05-02T08:00:00Z' }],
  ])('status: offers nothing when %s', async (_case, lockedThrough, year) => {
    const { result } = await readStatus(
      { submitted: { kvittensnummer: 'K1' }, decided: null },
      [{ data: { bookkeeping_locked_through: lockedThrough } }, { data: [YEAR_2024, year] }],
    )

    expect(result).not.toHaveProperty('next')
  })

  it('status: offers nothing and reads no lock when nothing is on file', async () => {
    const { result, findCalls } = await readStatus({ submitted: null, decided: null }, [])

    expect(result).not.toHaveProperty('next')
    expect(findCalls('company_settings', 'select')).toEqual([])
  })

  it('status: a decided declaration counts as filed too', async () => {
    const { result } = await readStatus(
      { submitted: null, decided: { beslutadTidpunkt: '2025-05-02T10:00:00Z' } },
      [{ data: { bookkeeping_locked_through: '2025-02-28' } }, { data: [YEAR_2024, OPEN_YEAR] }],
    )

    expect(result.next?.args).toEqual({ bookkeeping_locked_through: '2025-03-31' })
  })

  it('status: says that an unclosed räkenskapsår behind the lock cannot get its bokslut booked', async () => {
    const { result } = await readStatus(
      { submitted: { kvittensnummer: 'K1' }, decided: null },
      // March 2025 is filed while the books of 2024 are still open.
      [{ data: { bookkeeping_locked_through: null } }, { data: [{ ...YEAR_2024, is_closed: false }, OPEN_YEAR] }],
    )

    expect(result.next?.description).toContain(
      'Say too that the räkenskapsår ending 2024-12-31 is not closed, so its bokslut cannot be booked until the lock date is moved back.',
    )
    expect(result.next?.args).toEqual({ bookkeeping_locked_through: '2025-03-31' })
  })

  it('status: offers nothing when the lock could not be read', async () => {
    const { result } = await readStatus(
      { submitted: { kvittensnummer: 'K1' }, decided: null },
      [{ data: null, error: { message: 'connection reset' } } as never],
    )

    expect(result).not.toHaveProperty('next')
  })
})

describe("gnubok_vat_declaration_submit: the company's own cadence", () => {
  // Skatteverket knows a declaration by its last month alone (202609). A
  // quarter staged for a company that declares monthly was signed as the
  // company's September, with the whole quarter's moms in it.
  type Refusal = Error & { code?: string; issues?: Array<{ field: string; message: string }> }

  it('refuses a quarter for a company that declares monthly: no ledger read, no Skatteverket call, nothing staged', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { moms_period: 'monthly' } })

    const thrown = await vatSubmit
      .execute({ period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Refusal)

    expect(thrown?.code).toBe('VALIDATION_ERROR')
    expect(thrown?.message).toContain('period_type=monthly')
    expect(thrown?.issues).toEqual([{ field: 'period_type', message: expect.stringContaining('per månad') }])
    expect(mockBuildMomsuppgift).not.toHaveBeenCalled()
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })

  it.each([
    ['yearly', 'quarterly', { period_type: 'quarterly', year: 2026, period: 4 }],
    ['quarterly', 'monthly', { period_type: 'monthly', year: 2026, period: 9 }],
    ['quarterly', 'yearly', { period_type: 'yearly', year: 2026 }],
  ])('refuses for a company that declares %s a %s period too', async (momsPeriod, _asked, args) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { moms_period: momsPeriod } })

    const thrown = await vatSubmit
      .execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Refusal)

    expect(thrown?.code).toBe('VALIDATION_ERROR')
    expect(thrown?.message).toContain(`period_type=${momsPeriod}`)
    expect(mockSkvRequest).not.toHaveBeenCalled()
  })

  it('stages when the company has set no momsperiod: there is nothing to compare with', async () => {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202609', momsuppgift: { summaMoms: 100 }, declaration: COMPLETE_VAT_DECLARATION })
    mockSkvRequest.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: 'OK' }) })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { moms_period: null } })
    for (let read = 0; read < 4; read++) enqueue({ data: null })
    enqueue({ data: { id: 'op-1' }, error: null })

    const result = (await vatSubmit.execute(
      { period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as { staged: boolean }

    expect(result.staged).toBe(true)
  })
})

describe('gnubok_vat_declaration_submit: completeness gate', () => {
  // The approval commit runs the same verdict (the submit chain) and would
  // consume the op; refusing here means nothing is staged that cannot file.
  it('refuses an incomplete declaration with VAT_DECLARATION_INCOMPLETE: nothing staged, no Skatteverket call', async () => {
    mockBuildMomsuppgift.mockResolvedValue({
      redovisare: '165560000000', redovisningsperiod: '202503', momsuppgift: { summaMoms: 0 },
      declaration: INCOMPLETE_VAT_DECLARATION,
    })
    const { supabase, findCalls } = createQueuedMockSupabase()

    const thrown = await vatSubmit
      .execute({ period_type: 'monthly', year: 2025, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err as Error & { code?: string; remediation?: { tool?: string } })

    expect(thrown?.code).toBe('VAT_DECLARATION_INCOMPLETE')
    expect(thrown?.message).toMatch(/RC_BASIS_MISSING/)
    expect(thrown?.remediation?.tool).toBe('gnubok_vat_declaration_validate')
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })
})

// An unfinished SIE import holds every read of the books an agent makes: the
// dispatcher runs each tool inside withSIEExternalReport. Staging reads the
// same books as gnubok_vat_declaration_validate, sends their figures to
// Skatteverket's /kontrollera and shows them in the preview the approver
// reviews.
describe('gnubok_vat_declaration_submit while an SIE import is unfinished', () => {
  it('is refused SIE_IMPORT_UNFINISHED before the books are read: no Skatteverket call, nothing staged', async () => {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202503', momsuppgift: { summaMoms: 100 }, declaration: COMPLETE_VAT_DECLARATION })
    mockSkvRequest.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: 'OK' }) })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { moms_period: 'monthly' } })
    for (let read = 0; read < 4; read++) enqueue({ data: null })
    enqueue({ data: { id: 'op-1' }, error: null })
    // acquire_sie_period_read's own refusal (migration 20260913200705).
    supabase.rpc.mockImplementation(async (fn: string) => fn === 'acquire_sie_period_read'
      ? { data: null, error: { code: '55000', message: 'SIE_IMPORT_HOLD: importen pågår eller är oavslutad: fortsätt eller ångra den' } }
      : { data: null, error: null })

    const thrown = await withSIEExternalReport(supabase as never, 'company-1', vatSubmit.name, () =>
      vatSubmit.execute({ period_type: 'monthly', year: 2025, period: 3 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
    ).then(() => null, (err: unknown) => err)

    expect(thrown).not.toBeNull()
    expect(toToolError(thrown, { toolName: vatSubmit.name }).error).toMatchObject({
      code: 'SIE_IMPORT_UNFINISHED',
      retryable: false,
      remediation: { tool: 'gnubok_sie_import_status' },
    })
    expect(mockBuildMomsuppgift).not.toHaveBeenCalled()
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })
})

describe('gnubok_agi_submit', () => {
  // Earned in September, paid in October: declared for October.
  const RUN = {
    id: 'sr-1', status: 'booked', period_year: 2026, period_month: 9, payment_date: '2026-10-06', agi_generated_at: '2026-10-06T08:00:00Z', agi_submitted_at: null,
  }
  const DECLARATION = {
    id: 'decl-1', status: 'generated', xml_content: '<agi/>', salary_run_ids: null, employee_count: 2, total_gross: 70000, total_tax: 16800, total_avgifter: 21994,
  }
  const FIGURES = { employee_count: 2, total_gross: 70000, total_tax: 16800, avgifter_to_pay_amount: 21994 }

  /** The tool's answer, and the preview it stored for the approver. */
  async function stageFiling(run: Record<string, unknown>, declaration: Record<string, unknown> | null, scopes?: string[]) {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: run }) // salary_runs
    enqueue({ data: declaration }) // agi_declarations
    enqueue({ data: null }) // resolvePeriodStatusForDate: company_settings
    enqueue({ data: null }) // resolvePeriodStatusForDate: fiscal_periods
    enqueue({ data: { id: 'op-1' }, error: null }) // insert
    const answer = (await agiSubmit.execute(
      { salary_run_id: 'sr-1', ...(scopes ? { __keyScopes: scopes } : {}) }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as { staged: boolean; risk_level: string; preview: Record<string, unknown> }
    const [stored] = findCall('pending_operations', 'insert') as [{ preview_data: Record<string, unknown> }]
    const read = ['salary_runs', 'agi_declarations'].map((table) => String(findCall(table, 'select')?.[0]))
    return { answer, stored: stored.preview_data, read }
  }

  it('stages from local preconditions with zero SKV calls', async () => {
    const { answer } = await stageFiling(RUN, DECLARATION)
    expect(answer.staged).toBe(true)
    expect(answer.risk_level).toBe('high')
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(mockKvittenser).not.toHaveBeenCalled()
  })

  it('previews the payout month as the AGI period (agent feedback seq 948847), and the figures the approver checks', async () => {
    const { answer, stored, read } = await stageFiling(RUN, DECLARATION)
    expect(answer.preview).toMatchObject({ period: '2026-10', earned_period: '2026-09', payment_date: '2026-10-06', ...FIGURES })
    expect(stored).toMatchObject(FIGURES)
    for (const column of ['agi_generated_at', 'agi_submitted_at']) expect(read[0]).toContain(column)
    for (const column of ['salary_run_ids', 'employee_count', 'total_gross', 'total_tax', 'total_avgifter']) expect(read[1]).toContain(column)
  })

  it('names no single run for a declaration that sums several', async () => {
    const { stored } = await stageFiling(RUN, { ...DECLARATION, salary_run_ids: ['sr-1', 'sr-2'] })
    expect(stored).toMatchObject({ period: '2026-10', ...FIGURES })
    expect(stored).not.toHaveProperty('earned_period')
    expect(stored).not.toHaveProperty('payment_date')
    expect((await stageFiling(RUN, { ...DECLARATION, salary_run_ids: ['sr-1'] })).stored).toHaveProperty('earned_period', '2026-09')
  })

  it('answers the declared pay only to a key with payroll:read, and stores it for the approver either way', async () => {
    const without = await stageFiling(RUN, DECLARATION, ['skatteverket:write'])
    expect(without.answer.staged).toBe(true)
    expect(JSON.stringify(without.answer)).not.toMatch(/70000|16800|21994/)
    expect(without.answer.preview).toEqual({ withheld: expect.stringContaining('payroll:read') })
    expect(without.stored).toMatchObject(FIGURES)
    expect((await stageFiling(RUN, DECLARATION, ['skatteverket:write', 'payroll:read'])).answer.preview).toMatchObject(FIGURES)
  })

  it('refuses when the run has no declaration, or only one from before a run of the month was taken back', async () => {
    const refusal = (text: string) => ({ code: 'AGI_SUBMIT_NOT_GENERATED', message: expect.stringContaining(text) })
    await expect(stageFiling(RUN, null)).rejects.toMatchObject(refusal('has been generated for salary run sr-1 yet'))
    await expect(stageFiling({ ...RUN, agi_generated_at: null }, DECLARATION)).rejects.toMatchObject(refusal('taken back'))
    // Another run of the month went back: the declaration covers no run until it is made again.
    await expect(stageFiling(RUN, { ...DECLARATION, salary_run_ids: [] })).rejects.toMatchObject(refusal('taken back'))
    // A filed one is not generated again: its stamp may be the filing's alone.
    expect((await stageFiling({ ...RUN, agi_generated_at: null, agi_submitted_at: '2026-10-08T08:00:00Z' }, DECLARATION)).answer.staged).toBe(true)
  })
})

describe('gnubok_agi_status: run-scoped filing state', () => {
  // The period-keyed extension_data record is shared by every salary run of
  // the month (a correction coexists with the run it corrects, migration
  // 20260414130000). The tool must resolve it per run via
  // lib/salary/agi-submission-state.ts, exactly like AGIPanel: a correction
  // run reports unfiled-for-this-run even though the ORIGINAL's record says
  // 'signed', so the filing action stays visible.
  const ORIGINAL_RECORD = {
    status: 'signed',
    kvittensnummer: 'KV-ORIG-1',
    salaryRunId: 'sr-original',
    signeradTid: '2026-07-01T09:00:00Z',
    updatedAt: '2026-07-01T09:00:00Z',
  }

  function enqueueStatusReads(
    enqueue: (r: { data?: unknown; error?: unknown }) => void,
    run: Record<string, unknown>,
    record: Record<string, unknown> | null,
  ) {
    enqueue({ data: run }) // salary_runs
    enqueue({ data: record ? { value: JSON.stringify(record) } : null }) // extension_data
  }

  beforeEach(() => {
    mockResolveArbetsgivare.mockResolvedValue('165560000000')
    // Nothing retrievable live: the run-scoping under test is purely local.
    mockKvittenser.mockResolvedValue({ ok: false, status: 404 })
    mockResolveUserReadAuth.mockResolvedValue({
      ok: true,
      auth: { mode: 'user', userId: 'user-1', companyId: 'company-1' },
      source: 'user',
      tokenUserId: 'user-1',
    })
  })

  it('a correction run reports generated (unfiled) although the period record is the original run\'s signed receipt', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueStatusReads(enqueue, {
      id: 'sr-correction',
      period_year: 2026,
      period_month: 6,
      agi_generated_at: '2026-07-05T10:00:00Z',
      agi_submitted_at: null,
    }, ORIGINAL_RECORD)

    const result = (await agiStatus.execute(
      { salary_run_id: 'sr-correction' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as {
      filing_state: string
      kvittensnummer: string | null
      local_state: Record<string, unknown> | null
    }

    // The correction has its own XML but no submission of its own: the
    // original's receipt must not render it as filed.
    expect(result.filing_state).toBe('generated')
    expect(result.kvittensnummer).toBeNull()
    expect(result.local_state).toBeNull()
  })

  it('the run that owns the record reports signed with its kvittensnummer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueStatusReads(enqueue, {
      id: 'sr-original',
      period_year: 2026,
      period_month: 6,
      agi_generated_at: '2026-06-28T08:00:00Z',
      agi_submitted_at: '2026-07-01T09:00:00Z',
    }, ORIGINAL_RECORD)

    const result = (await agiStatus.execute(
      { salary_run_id: 'sr-original' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as {
      filing_state: string
      kvittensnummer: string | null
      local_state: Record<string, unknown> | null
    }

    expect(result.filing_state).toBe('signed')
    expect(result.kvittensnummer).toBe('KV-ORIG-1')
    expect(result.local_state).toMatchObject({ status: 'signed', salaryRunId: 'sr-original' })
  })

  it('answers a failed read of the run record as the failure, never as an unfiled AGI', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        id: 'sr-original',
        period_year: 2026,
        period_month: 6,
        agi_generated_at: '2026-06-28T08:00:00Z',
        agi_submitted_at: '2026-07-01T09:00:00Z',
      },
    })
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }) // extension_data

    await expect(
      agiStatus.execute({ salary_run_id: 'sr-original' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
    ).rejects.toMatchObject({ code: '57014' })
  })

  it('cache deleted by the kvittens cron: the receipt is served from agi_declarations (#1597)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueStatusReads(enqueue, {
      id: 'sr-original',
      period_year: 2026,
      period_month: 6,
      agi_generated_at: '2026-06-28T08:00:00Z',
      agi_submitted_at: '2026-07-01T09:00:00Z',
    }, null)
    enqueue({
      data: {
        salary_run_id: 'sr-original',
        status: 'submitted',
        kvittensnummer: 'KV-ORIG-1',
        submitted_at: '2026-07-01T09:00:00Z',
        response_data: {
          signeradAv: '191212121212',
          signeradTid: '2026-07-01T09:00:00Z',
          submittedAtEstimated: false,
        },
      },
    }) // agi_declarations

    const result = (await agiStatus.execute(
      { salary_run_id: 'sr-original' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as {
      filing_state: string
      kvittensnummer: string | null
      local_state: Record<string, unknown> | null
    }

    expect(result.filing_state).toBe('signed')
    expect(result.kvittensnummer).toBe('KV-ORIG-1')
    expect(result.local_state).toMatchObject({
      status: 'signed',
      signeradAv: '191212121212',
      submittedAtEstimated: false,
      source: 'declaration',
    })
  })

  it('reads the payout month, not the earned month (agent feedback seq 948847)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueStatusReads(enqueue, {
      id: 'sr-late',
      period_year: 2026,
      period_month: 9,
      payment_date: '2026-10-06',
      agi_generated_at: '2026-10-05T10:00:00Z',
      agi_submitted_at: null,
    }, null)
    enqueue({ data: null }) // agi_declarations fallback

    const result = (await agiStatus.execute(
      { salary_run_id: 'sr-late' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as { period: string }

    expect(result.period).toBe('202610')
    const keyFilter = findCalls('extension_data', 'eq').find((args) => args[0] === 'key')
    expect(keyFilter?.[1]).toBe('agi_submission_202610')
    expect(mockKvittenser).toHaveBeenCalledWith(expect.anything(), '165560000000', '202610', expect.anything())
  })

  it('a run with neither XML nor record reports none', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueStatusReads(enqueue, {
      id: 'sr-fresh',
      period_year: 2026,
      period_month: 6,
      agi_generated_at: null,
      agi_submitted_at: null,
    }, null)

    const result = (await agiStatus.execute(
      { salary_run_id: 'sr-fresh' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as { filing_state: string; kvittensnummer: string | null; local_state: unknown }

    expect(result.filing_state).toBe('none')
    expect(result.kvittensnummer).toBeNull()
    expect(result.local_state).toBeNull()
  })

  // Production since July (#973, #2226): Skatteverket's gateway refuses the
  // APIGW client for the hantera API. The submit tool tells the agent to poll
  // this tool after signing; failing it with SKATTEVERKET_ACCESS_DENIED sent
  // the user off to fix a behörighet that was never the problem.
  it('survives the gateway refusing the APIGW client: local state plus kvittens_read unavailable', async () => {
    mockKvittenser.mockRejectedValue(
      new SkatteverketAuthError('Skatteverkets API-gateway nekade anropet.', 'ACCESS_DENIED', 'APIGW_CLIENT_REFUSED'),
    )
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueStatusReads(enqueue, {
      id: 'sr-waiting',
      period_year: 2026,
      period_month: 9,
      agi_generated_at: '2026-09-21T07:50:00Z',
      agi_submitted_at: null,
    }, { status: 'awaiting_signing', salaryRunId: 'sr-waiting', updatedAt: '2026-09-21T07:58:00Z' })

    const result = (await agiStatus.execute(
      { salary_run_id: 'sr-waiting' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as { filing_state: string; kvittenser: unknown; kvittens_read: string }

    expect(result.filing_state).toBe('awaiting_signing')
    expect(result.kvittenser).toBeNull()
    expect(result.kvittens_read).toBe('unavailable')
  })

  it('reports kvittens_read ok otherwise, with no note', async () => {
    const live = createQueuedMockSupabase()
    enqueueStatusReads(live.enqueue, {
      id: 'sr-fresh', period_year: 2026, period_month: 6, agi_generated_at: null, agi_submitted_at: null,
    }, null)
    const ok = (await agiStatus.execute(
      { salary_run_id: 'sr-fresh' }, 'company-1', 'user-1', live.supabase as never, { type: 'api_key' },
    )) as Record<string, unknown>
    expect(ok.kvittens_read).toBe('ok')
    expect(ok).not.toHaveProperty('note')
    expect(ok).not.toHaveProperty('next')
  })

  it('a throttled or refused read is still an error: a login would not help', async () => {
    for (const code of ['RATE_LIMITED', 'BEHORIGHET_SAKNAS'] as const) {
      mockKvittenser.mockRejectedValue(new SkatteverketAuthError('Nej.', code))
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueueStatusReads(enqueue, {
        id: 'sr-fresh', period_year: 2026, period_month: 6, agi_generated_at: null, agi_submitted_at: null,
      }, null)
      await expect(
        agiStatus.execute({ salary_run_id: 'sr-fresh' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
      ).rejects.toBeTruthy()
    }
  })
})

describe('gnubok_vat_declaration_status: the company-scoped read the v1 route and dashboard make', () => {
  // The tool used to read with the caller's own Skatteverket token only, so a
  // member who had not connected BankID personally got NOT_CONNECTED for a
  // company whose declaration v1 and the dashboard read fine (through another
  // member's token or the ombud grant). It now calls the same service.
  it('calls fetchVatDeclarationStatus with the period and state, and returns its answer', async () => {
    mockFetchVatDeclarationStatus.mockResolvedValue({
      ok: true, redovisare: '165560000000', redovisningsperiod: '202603',
      submitted: { kvittensnummer: 'K1' }, decided: null,
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    // The books are locked through the period's last day: no lock to offer.
    enqueue({ data: { bookkeeping_locked_through: '2026-03-31' } })

    const result = await vatStatus.execute(
      { period_type: 'yearly', year: 2026, period: 1, state: 'submitted' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )

    expect(mockFetchVatDeclarationStatus).toHaveBeenCalledWith(
      supabase, 'user-1', 'company-1', { periodType: 'yearly', year: 2026, period: 1, state: 'submitted' },
    )
    expect(result).toEqual({
      redovisare: '165560000000', redovisningsperiod: '202603', submitted: { kvittensnummer: 'K1' }, decided: null,
    })
    // No door-local Skatteverket call or token read.
    expect(mockSkvRequest).not.toHaveBeenCalled()
  })

  it.each([
    ['SKATTEVERKET_API_ERROR', 502, 'Skatteverket svarade med 500.'],
    ['VALIDATION_ERROR', 400, 'Organisationsnummer saknas i företagsinställningar'],
  ])('throws the service failure under its structured code: %s', async (code, httpStatus, error) => {
    mockFetchVatDeclarationStatus.mockResolvedValue({ ok: false, code, http_status: httpStatus, error })
    const { supabase } = createQueuedMockSupabase()

    await expect(
      vatStatus.execute({ period_type: 'quarterly', year: 2026, period: 1 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
    ).rejects.toMatchObject({ code, message: error })
  })

  it('says the beslut is unknown, not undecided, when only the filing could be read', async () => {
    mockFetchVatDeclarationStatus.mockResolvedValue({
      ok: true, redovisare: '165560000000', redovisningsperiod: '202603',
      submitted: [{ kvittensnummer: 'K1' }], decided: null,
      decidedUnread: { code: 'SKATTEVERKET_RATE_LIMITED', error: 'Försök igen om en stund.' },
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { bookkeeping_locked_through: '2026-03-31' } })

    const result = await vatStatus.execute(
      { period_type: 'quarterly', year: 2026, period: 1 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )

    expect(result).toEqual({
      redovisare: '165560000000', redovisningsperiod: '202603', submitted: [{ kvittensnummer: 'K1' }], decided: null,
      decided_read: 'unavailable',
      note: expect.stringContaining('decided is unknown, not undecided'),
    })
  })
})

// Without a live login a third of the status calls answered
// SKATTEVERKET_NOT_CONNECTED although Accounted knew the filing. They now
// answer Accounted's own record, marked as that, with whose session is missing
// (never "your own" unless it was) and how to connect. What is not on record
// here is never said as "not filed".
describe('Skatteverket status tools: no live login, so the own record answers', () => {
  const NOT_CONNECTED = {
    ok: false,
    code: 'SKATTEVERKET_NOT_CONNECTED',
    http_status: 401,
    error: 'Sessionen har gått ut. Logga in med BankID igen.',
  }
  const row = (userId: string) => ({ user_id: userId, status: 'active', created_at: '2026-10-26T08:00:00Z' })
  const CONNECT = { tool: 'gnubok_connect_skatteverket', description: expect.stringContaining('connect_url') }

  interface OnRecord {
    skatteverket_read: string
    accounted_record: {
      filing: { filed_on: string | null; source: string; reference: string | null } | null
      waiting_for_signature: { signing_url: string; locked_at: string | null } | null
    }
    note: string
    next: unknown
  }

  describe('gnubok_vat_declaration_status', () => {
    const filedQuarter = (extra: Record<string, unknown> = {}) => ({
      id: 'deadline-1',
      tax_deadline_type: 'moms_quarterly',
      tax_period: '2026-Q3',
      is_completed: true,
      completed_at: '2026-11-10T09:00:00.000Z',
      status: 'confirmed',
      notes: 'Skatteverkets referens: KV-1',
      due_date: '2026-11-12',
      ...extra,
    })
    const vatRead = (tables: Parameters<typeof createTableMockSupabase>[0] = {}, tokens: unknown[] = []) => {
      mockFetchVatDeclarationStatus.mockResolvedValue(NOT_CONNECTED)
      const double = createTableMockSupabase({
        company_settings: { data: { org_number: '556000-0000', entity_type: 'aktiebolag' } },
        fiscal_periods: { data: [] },
        skatteverket_tokens: { data: tokens },
        company_members: membersOf(tokens),
        profiles: { data: { full_name: 'Anna Admin' } },
        ...tables,
      })
      const answer = vatStatus.execute(
        { period_type: 'quarterly', year: 2026, period: 3 }, 'company-1', 'user-1', double.supabase as never, { type: 'api_key' },
      ) as Promise<OnRecord & Record<string, unknown>>
      return { answer, ...double }
    }
    const state = (value: Record<string, unknown>) => ({ data: { value: JSON.stringify(value) } })

    it('answers the filing on record with its kvittens, and that Skatteverket was not asked', async () => {
      const { answer, findCalls } = vatRead({ deadlines: { data: [filedQuarter()] } })
      const result = await answer

      expect(result).toMatchObject({
        redovisare: '165560000000',
        redovisningsperiod: '202609',
        skatteverket_read: 'not_connected',
        accounted_record: {
          filing: { filed_on: '2026-11-10', source: 'skatteverket', reference: 'KV-1' },
          waiting_for_signature: null,
        },
        next: CONNECT,
      })
      expect(result.note).toMatch(/^Skatteverket was not asked: No live Skatteverket session/)
      expect(result.note).toContain('on record as filed on 2026-11-10, confirmed by a Skatteverket kvittens')
      expect(findCalls('extension_data', 'eq')).toContainEqual(['key', 'submission_202609'])
      expect(findCalls('deadlines', 'eq')).toContainEqual(['company_id', 'company-1'])
    })

    // Declared from another program before the company came here: no
    // räkenskapsår here ends in that year, and the filing is on record.
    it('answers a filed year the books have nothing on', async () => {
      mockFetchVatDeclarationStatus.mockResolvedValue(NOT_CONNECTED)
      const filedYear = filedQuarter({ tax_deadline_type: 'moms_yearly', tax_period: '2023', completed_at: '2024-02-20T12:00:00.000Z', status: 'submitted', notes: null })
      const { supabase, findCalls } = createTableMockSupabase({
        company_settings: { data: { org_number: '556000-0000', entity_type: 'aktiebolag' } },
        fiscal_periods: { data: [{ period_start: '2026-01-01', period_end: '2026-12-31' }] },
        skatteverket_tokens: { data: [] },
        company_members: membersOf([]),
        deadlines: { data: [filedYear] },
      })

      const result = (await vatStatus.execute(
        { period_type: 'yearly', year: 2023, period: 1 }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
      )) as OnRecord & Record<string, unknown>

      expect(result).toMatchObject({
        redovisningsperiod: '202312',
        accounted_record: { filing: { filed_on: '2024-02-20', source: 'manual', reference: null }, waiting_for_signature: null },
      })
      expect(findCalls('extension_data', 'eq')).toContainEqual(['key', 'submission_202312'])
    })

    // null under submitted otherwise means "nothing on file at Skatteverket",
    // and an agent that reads it so files the period a second time. The keys
    // stay (output-required-keys.test.ts): the reason stands before them.
    it('says submitted and decided are null because Skatteverket was not asked, before the nulls', async () => {
      for (const deadlines of [[filedQuarter()], []]) {
        const result = await vatRead({ deadlines: { data: deadlines } }).answer
        expect(result).toMatchObject({ submitted: null, decided: null })
        expect(result.note).toContain('submitted and decided are null for that reason, not because nothing is on file there')
        const keys = Object.keys(result)
        expect(keys.indexOf('skatteverket_read')).toBeLessThan(keys.indexOf('submitted'))
        expect(keys.indexOf('note')).toBeLessThan(keys.indexOf('submitted'))
      }
      const { properties } = vatStatus.outputSchema as { properties: Record<string, { description: string }> }
      expect(properties.submitted.description).toContain('or not asked (see note)')
    })

    it('nothing on record is not "not filed"', async () => {
      const result = await vatRead({ deadlines: { data: [filedQuarter({ tax_period: '2026-Q2' })] } }).answer
      expect(result.accounted_record).toEqual({ filing: null, waiting_for_signature: null })
      expect(result.note).toContain('No filing of the period is on record here. That does not mean it is not filed at Skatteverket')
    })

    it('a filing a person marked is said as that', async () => {
      const result = await vatRead({ deadlines: { data: [filedQuarter({ status: 'submitted', notes: null })] } }).answer
      expect(result.accounted_record.filing).toEqual({ filed_on: '2026-11-10', source: 'manual', reference: null })
      expect(result.note).toContain('recorded in Accounted without a Skatteverket kvittens')
    })

    it('a signed state answers when the calendar holds no record of it', async () => {
      const result = await vatRead({
        deadlines: { data: [] },
        extension_data: state({ status: 'signed', kvittensnummer: 'KV-2', filedAt: '2026-11-10T09:00:00.000Z' }),
      }).answer
      expect(result.accounted_record.filing).toEqual({ filed_on: '2026-11-10', source: 'skatteverket', reference: 'KV-2' })
    })

    it('a declaration locked for signing waits, over a filed period too, until its own kvittens is on record', async () => {
      const locked = (kvittenserAtLock: string[]) =>
        state({
          status: 'draft_locked',
          signeringsLank: 'https://skv.test/sign',
          lockedAt: '2026-11-20T09:00:00.000Z',
          updatedAt: '2026-11-20T09:00:00.000Z',
          kvittenserAtLock,
        })
      const waiting = { signing_url: 'https://skv.test/sign', locked_at: '2026-11-20T09:00:00.000Z' }

      const first = await vatRead({ deadlines: { data: [] }, extension_data: locked([]) }).answer
      expect(first.accounted_record).toEqual({ filing: null, waiting_for_signature: waiting })
      expect(first.note).toContain('It may have been signed since: ask the user before sending them to signing_url')

      // A correction: the kvittens on record is the one it corrects.
      const correction = await vatRead({ deadlines: { data: [filedQuarter()] }, extension_data: locked(['KV-1']) }).answer
      expect(correction.accounted_record).toMatchObject({ filing: { reference: 'KV-1' }, waiting_for_signature: waiting })

      // Signed: the kvittens on record came after the lock.
      const signed = await vatRead({ deadlines: { data: [filedQuarter()] }, extension_data: locked([]) }).answer
      expect(signed.accounted_record).toMatchObject({ filing: { reference: 'KV-1' }, waiting_for_signature: null })
    })

    it('names the member whose connection the read ran on, and says "your own" only when it was', async () => {
      const other = await vatRead({}, [row('user-2')]).answer
      expect(other.note).toContain('made by Anna Admin, another member of the company')
      expect(other.note).not.toMatch(/your own/i)

      const own = await vatRead({}, [row('user-2'), row('user-1')]).answer
      expect(own.note).toMatch(/^Skatteverket was not asked: This read uses your own Skatteverket BankID login/)
    })

    it('a record that cannot be read is refused as before, never answered as nothing on record', async () => {
      for (const table of ['deadlines', 'extension_data']) {
        const { answer } = vatRead({ [table]: { data: null, error: { message: 'timeout' } } })
        const thrown = await answer.then(() => null, (err: unknown) => err)
        const error = toToolError(thrown, { toolName: 'gnubok_vat_declaration_status' }).error
        expect(error, table).toMatchObject({
          code: 'SKATTEVERKET_NOT_CONNECTED',
          retryable: false,
          remediation: { tool: 'gnubok_connect_skatteverket' },
        })
        expect(error.message_en).toContain('Do not retry until the user confirms.')
        expect(error.message_en).toContain('Meanwhile: gnubok_list_vat_filings needs no connection')
      }
      expect(tools.some((t) => t.name === 'gnubok_list_vat_filings')).toBe(true)
    })

    it('says in its description what it answers without a login', () => {
      expect(vatStatus.description).toContain("Accounted's own record (skatteverket_read not_connected)")
    })
  })

  // crm#1263: the receipts were read on the caller's own token only, so a
  // member who never connected was told NOT_CONNECTED for a connected company.
  describe('gnubok_agi_status', () => {
    const agiStatusRead = (tokens: unknown[], run: Record<string, unknown> = {}) => {
      mockResolveArbetsgivare.mockResolvedValue('165560000000')
      const { supabase } = createTableMockSupabase({
        salary_runs: {
          data: { id: 'sr-1', period_year: 2026, period_month: 9, agi_generated_at: null, agi_submitted_at: null, ...run },
        },
        skatteverket_tokens: { data: tokens },
        company_members: membersOf(tokens),
        profiles: { data: { full_name: 'Anna Admin' } },
      })
      return agiStatus.execute(
        { salary_run_id: 'sr-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
      ) as Promise<{ filing_state: string; kvittenser: unknown; kvittens_read: string; note: string; next: unknown }>
    }

    it("reads the receipts on another member's token when the caller has none", async () => {
      mockKvittenser.mockResolvedValue({ ok: true, data: { kvittenser: [{ uuidKvittens: 'kv-1' }] } })

      const result = await agiStatusRead([row('user-2')])

      expect(mockKvittenser).toHaveBeenCalledTimes(1)
      // The token that serves the read is the connected member's ...
      expect(mockKvittenser.mock.calls[0][0]).toMatchObject({ mode: 'user', userId: 'user-2', companyId: 'company-1' })
      // ... and the audit row names the caller who asked.
      expect(mockKvittenser.mock.calls[0][3]).toEqual({ companyId: 'company-1', userId: 'user-1' })
      expect(result.kvittenser).toEqual([{ uuidKvittens: 'kv-1' }])
      expect(result.kvittens_read).toBe('ok')
    })

    it("prefers the caller's own token when they have one", async () => {
      mockKvittenser.mockResolvedValue({ ok: true, data: { kvittenser: [] } })

      await agiStatusRead([row('user-2'), row('user-1')])

      expect(mockKvittenser.mock.calls[0][0]).toMatchObject({ mode: 'user', userId: 'user-1', companyId: 'company-1' })
    })

    it('makes no Skatteverket call when no member is connected, and answers the record', async () => {
      const result = await agiStatusRead([], { agi_generated_at: '2026-10-01T10:00:00Z' })

      expect(mockKvittenser).not.toHaveBeenCalled()
      expect(result).toMatchObject({ filing_state: 'generated', kvittenser: null, kvittens_read: 'not_connected', next: CONNECT })
      expect(result.note).toMatch(/^Skatteverket was not asked: No live Skatteverket session serves this company's reads/)
      expect(result.note).toContain('does not mean the AGI is not filed at Skatteverket')
    })

    it('a filed run is answered as filed without any login', async () => {
      const result = await agiStatusRead([], {
        agi_generated_at: '2026-10-01T10:00:00Z',
        agi_submitted_at: '2026-10-08T09:00:00Z',
      })
      expect(result).toMatchObject({ filing_state: 'signed', kvittens_read: 'not_connected' })
      expect(result.note).toContain('on record as filed, confirmed by a Skatteverket kvittens')
      expect(result.note).not.toContain('does not mean')
    })

    it('never reads on a session flagged for reconsent, and names whose it is', async () => {
      const result = await agiStatusRead([{ ...row('user-2'), status: 'needs_reconsent' }])

      expect(mockKvittenser).not.toHaveBeenCalled()
      expect(result.kvittens_read).toBe('not_connected')
      expect(result.note).toContain('made by Anna Admin, another member of the company')
    })

    it('a session that dies during the read answers the same, naming the member', async () => {
      mockKvittenser.mockRejectedValue(new SkatteverketAuthError('Sessionen har gått ut. Logga in med BankID igen.', 'SESSION_EXPIRED'))

      const result = await agiStatusRead([row('user-2')])

      expect(result).toMatchObject({ filing_state: 'none', kvittenser: null, kvittens_read: 'not_connected', next: CONNECT })
      expect(result.note).toContain('made by Anna Admin, another member of the company')
      expect(result.note).not.toMatch(/your own/i)
    })

    it('declares the marker', () => {
      const props = (agiStatus.outputSchema as { properties: Record<string, { enum?: string[]; description?: string }> }).properties
      expect(props.kvittens_read.enum).toEqual(['ok', 'unavailable', 'not_connected'])
      expect(props.kvittens_read.description).toContain('does not mean unfiled at Skatteverket')
    })
  })
})

describe('Skatteverket tools: Skatteverket does not answer', () => {
  // Replays the twelve calls of 2026-11-05 12:39 to 12:44 UTC (one company,
  // six gnubok_vat_declaration_validate and six gnubok_vat_declaration_status):
  // Skatteverket's reply did not come within the transport's 15 seconds, and
  // each call answered UNKNOWN_ERROR, not retryable, "The operation was
  // aborted due to timeout": no word on what had timed out or what to do.
  const PERIOD = { period_type: 'quarterly', year: 2026, period: 3 }

  /**
   * What the transport throws for each way of getting no answer: its time
   * limit, and a refused connection (skv-no-answer-fixture).
   */
  const noAnswers = (): unknown[] => NO_ANSWER.map(([, platform]) => asSkvUnavailable(platform()))

  const refusalOf = async (call: Promise<unknown>, toolName: string) => {
    const thrown = await call.then(() => null, (err: unknown) => err)
    expect(thrown, `${toolName} must refuse`).not.toBeNull()
    return toToolError(thrown, { toolName }).error
  }

  function expectUnavailable(error: ReturnType<typeof toToolError>['error']) {
    expect(error.code).toBe('SKATTEVERKET_UNAVAILABLE')
    expect(error.retryable).toBe(true)
    expect(error.message_en).toContain('Skatteverket did not answer')
    expect(error.message_en).toContain('Try the same call again in a few minutes.')
    // The connection is not the problem: the agent must not send the user to BankID.
    expect(error.remediation?.description).toContain('do not ask the user to reconnect')
    expect(error.remediation?.tool).toBeUndefined()
    expect(error.message_sv).toBe('Skatteverket svarade inte i tid. Försök igen om en stund.')
  }

  beforeEach(() => {
    mockBuildMomsuppgift.mockResolvedValue({ redovisare: '165560000000', redovisningsperiod: '202609', momsuppgift: {}, declaration: COMPLETE_VAT_DECLARATION })
  })

  it('gnubok_vat_declaration_validate names the check that needs no Skatteverket', async () => {
    for (const failure of noAnswers()) {
      mockSkvRequest.mockRejectedValue(failure)
      const { supabase } = createQueuedMockSupabase()
      const error = await refusalOf(
        validate.execute(PERIOD, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
        'gnubok_vat_declaration_validate',
      )
      expectUnavailable(error)
      expect(error.message_en).toContain('gnubok_vat_close_check with the same period arguments')
    }
    expect(tools.some((t) => t.name === 'gnubok_vat_close_check')).toBe(true)
  })

  it('gnubok_vat_declaration_submit says nothing was staged, and stages nothing', async () => {
    for (const failure of noAnswers()) {
      mockSkvRequest.mockRejectedValue(failure)
      const { supabase, findCalls } = createTableMockSupabase({})
      const error = await refusalOf(
        vatSubmit.execute(PERIOD, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
        'gnubok_vat_declaration_submit',
      )
      expectUnavailable(error)
      expect(error.message_en).toContain('Nothing was staged')
      expect(findCalls('pending_operations', 'insert')).toEqual([])
    }
  })

  // The service answers the missing answer itself (declaration-status.test.ts).
  it('gnubok_vat_declaration_status names the local record of filed periods', async () => {
    mockFetchVatDeclarationStatus.mockResolvedValue({
      ok: false, code: 'SKATTEVERKET_UNAVAILABLE', http_status: 503, error: 'Skatteverket svarade inte i tid. Försök igen om en stund.',
    })
    const { supabase } = createQueuedMockSupabase()
    const error = await refusalOf(
      vatStatus.execute(PERIOD, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
      'gnubok_vat_declaration_status',
    )
    expectUnavailable(error)
    expect(error.message_en).toContain('gnubok_list_vat_filings needs no connection')
  })

  it('gnubok_agi_status names the run record that needs no Skatteverket', async () => {
    mockResolveArbetsgivare.mockResolvedValue('165560000000')
    mockResolveUserReadAuth.mockResolvedValue({
      ok: true,
      auth: { mode: 'user', userId: 'user-1', companyId: 'company-1' },
      source: 'user',
      tokenUserId: 'user-1',
    })
    for (const failure of noAnswers()) {
      mockKvittenser.mockRejectedValue(failure)
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'sr-1', period_year: 2026, period_month: 9, agi_generated_at: null, agi_submitted_at: null } })
      enqueue({ data: null })
      const error = await refusalOf(
        agiStatus.execute({ salary_run_id: 'sr-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
        'gnubok_agi_status',
      )
      expectUnavailable(error)
      expect(error.message_en).toContain('gnubok_get_salary_run with salary_run_id sr-1')
    }
  })

  it('a failure that is not a missing answer keeps its own words', async () => {
    mockSkvRequest.mockRejectedValue(new Error('Unexpected token < in JSON'))
    const { supabase } = createQueuedMockSupabase()
    const error = await refusalOf(
      validate.execute(PERIOD, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
      'gnubok_vat_declaration_validate',
    )
    expect(error.code).toBe('UNKNOWN_ERROR')
    expect(error.message_en).toBe('Unexpected token < in JSON')
  })
})

describe('Skatteverket tools: scopes', () => {
  it('maps the five tools to the right scopes', () => {
    expect(TOOL_SCOPE_MAP.gnubok_vat_declaration_validate).toBe('compliance:read')
    expect(TOOL_SCOPE_MAP.gnubok_vat_declaration_status).toBe('compliance:read')
    expect(TOOL_SCOPE_MAP.gnubok_agi_status).toBe('compliance:read')
    expect(TOOL_SCOPE_MAP.gnubok_vat_declaration_submit).toBe('skatteverket:write')
    expect(TOOL_SCOPE_MAP.gnubok_agi_submit).toBe('skatteverket:write')
  })

  it('skatteverket:write is a staging scope → SoD conflict with approve', () => {
    expect(findStageApproveConflict(['skatteverket:write', 'pending_operations:approve'])).toBe('skatteverket:write')
    expect(findStageApproveConflict(['skatteverket:write'])).toBeNull()
  })
})

describe('gnubok_vat_declaration_status: output schema matches what Skatteverket sends', () => {
  // inlämnat is a LIST of submissions. A client that validates
  // structuredContent refused the whole result while the schema said object
  // (feedback seq 694132); via gnubok_call_tool the same call worked.
  it('allows an array for submitted and decided', () => {
    const props = (vatStatus.outputSchema as { properties: Record<string, { type: string[] }> }).properties
    expect(props.submitted.type).toEqual(expect.arrayContaining(['object', 'array', 'null']))
    expect(props.decided.type).toEqual(expect.arrayContaining(['object', 'array', 'null']))
  })

  it('passes an array answer through unchanged', async () => {
    const submissions = [{ kvittensnummer: 'K1' }, { kvittensnummer: 'K2' }]
    mockFetchVatDeclarationStatus.mockResolvedValue({
      ok: true, redovisare: '165560000000', redovisningsperiod: '202606', submitted: submissions, decided: null,
    })
    const { supabase } = createQueuedMockSupabase()

    const result = await vatStatus.execute(
      { period_type: 'quarterly', year: 2026, period: 2, state: 'submitted' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' },
    ) as { submitted: unknown }

    expect(result.submitted).toEqual(submissions)
  })
})
