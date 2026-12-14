import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { buildCanonicalAnnualReport } from '@/lib/bokslut/arsredovisning/model'
import { listAnnualReportVersions } from '@/lib/bokslut/arsredovisning/version-service'
import { tools } from '../server'

vi.mock('@/lib/bokslut/arsredovisning/model', () => ({
  buildCanonicalAnnualReport: vi.fn(),
}))

vi.mock('@/lib/bokslut/arsredovisning/version-service', () => ({
  listAnnualReportVersions: vi.fn(),
}))

// The register (SCB's Säteskommun): null is no answer, or the same säte.
const register = vi.hoisted(() => ({ unlike: vi.fn() }))
vi.mock('@/lib/company/registered-office', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/registered-office')>()),
  registeredOfficeUnlikeRegister: register.unlike,
}))

const annualReportToolNames = [
  'gnubok_preview_arsredovisning',
  'gnubok_validate_arsredovisning',
  'gnubok_list_arsredovisning_versions',
  'gnubok_get_arsredovisning_filing_status',
] as const

function tool(name: (typeof annualReportToolNames)[number]) {
  const found = tools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`Missing MCP tool ${name}`)
  return found
}

beforeEach(() => {
  vi.clearAllMocks()
  register.unlike.mockResolvedValue(null)
})

describe('annual report MCP tools', () => {
  it('registers every annual report tool as read-only and scope protected', () => {
    for (const name of annualReportToolNames) {
      const registered = tool(name)
      expect(registered.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      })
      expect(TOOL_SCOPE_MAP[name]).toBe('reports:read')
    }
  })

  it('uses signing validation before a report version is locked', async () => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
      report: { accounting_framework: 'k2', company: { org_number: '5560125790', registered_office: 'Göteborg' } },
      profile: {},
      eligibility: { k2_eligible: true },
      validation: { ok: true, issues: [] },
    } as never)

    const result = await tool('gnubok_validate_arsredovisning').execute(
      { fiscal_period_id: 'period-1', stage: 'signing' },
      'company-1',
      'user-1',
      supabase as never,
    )

    expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'period-1',
      { stage: 'signing', includeIxbrl: false },
    )
    expect(result).toMatchObject({ fiscal_period_id: 'period-1', framework: 'k2' })
  })

  describe('gnubok_validate_arsredovisning: the säte the document prints', () => {
    const validation = { ok: true, error_count: 0, warning_count: 0, issues: [] }
    const validate = async (registeredOffice: string | null) => {
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
        report: { accounting_framework: 'k2', company: { org_number: '5560125790', registered_office: registeredOffice } },
        profile: {},
        eligibility: {},
        validation,
      } as never)
      return (await tool('gnubok_validate_arsredovisning').execute(
        { fiscal_period_id: 'period-1' },
        'company-1',
        'user-1',
        createQueuedMockSupabase().supabase as never,
      )) as { validation: unknown; registered_office: { value: string | null; origin: string; differs_from_register?: Record<string, unknown> } }
    }

    it('says where the stored säte comes from, so it is not read as what the company typed', async () => {
      const result = await validate('Göteborg')
      expect(register.unlike).toHaveBeenCalledWith('5560125790', 'Göteborg')
      expect(result.registered_office.value).toBe('Göteborg')
      expect(result.registered_office.origin).toContain("filled from SCB's register (Säteskommun) when the company is created")
      expect(result.registered_office.origin).toContain('the user checks it against the bolagsordning')
      expect(result.registered_office).not.toHaveProperty('differs_from_register')
    })

    it('names the register\'s säte when the stored one is another, and leaves the validation as it was', async () => {
      register.unlike.mockResolvedValue('Göteborg')
      const result = await validate('Mölndal')
      expect(result.registered_office.differs_from_register).toMatchObject({
        code: 'REGISTERED_OFFICE_DIFFERS_FROM_REGISTER',
        registered_office: 'Mölndal',
        register_registered_office: 'Göteborg',
      })
      expect(result.registered_office.differs_from_register?.message_en).toContain(
        'The annual report must state the seat registered with Bolagsverket',
      )
      // A note beside the validation, never an issue in it: it cannot block a lock.
      expect(result.validation).toEqual(validation)
    })

    it('answers the validation without a register note for a document with no säte', async () => {
      const result = await validate(null)
      expect(result.registered_office.value).toBeNull()
      expect(result.registered_office).not.toHaveProperty('differs_from_register')
      expect(result.validation).toEqual(validation)
    })
  })

  it('says in the preview where the framework comes from and whether it is a confirmed choice', async () => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
      report: { accounting_framework: 'k2' },
      framework_source: 'company_default',
      framework_confirmed: false,
      profile: {},
      eligibility: { k2_eligible: true },
      validation: { ok: true, issues: [] },
    } as never)

    const result = await tool('gnubok_preview_arsredovisning').execute(
      { fiscal_period_id: 'period-1' },
      'company-1',
      'user-1',
      supabase as never,
    )

    expect(result).toMatchObject({ framework_source: 'company_default', framework_confirmed: false })
  })

  it('lists immutable versions through the canonical version service', async () => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(listAnnualReportVersions).mockResolvedValue([
      { id: 'version-1', version_number: 1, status: 'signed' },
    ] as never)

    const result = await tool('gnubok_list_arsredovisning_versions').execute(
      { fiscal_period_id: 'period-1' },
      'company-1',
      'user-1',
      supabase as never,
    )

    expect(listAnnualReportVersions).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'period-1',
    )
    expect(result).toMatchObject({
      fiscal_period_id: 'period-1',
      versions: [{ id: 'version-1', status: 'signed' }],
    })
  })

  it('keeps Bolagsverket technical document ids out of filing-status output', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        {
          id: 'submission-1',
          status: 'uploaded',
          idnummer: 'technical-id',
          bolagsverket_url: 'https://example.test/sign',
        },
      ],
      error: null,
    })

    const result = await tool('gnubok_get_arsredovisning_filing_status').execute(
      { fiscal_period_id: 'period-1' },
      'company-1',
      'user-1',
      supabase as never,
    ) as { submissions: Array<Record<string, unknown>> }

    expect(result.submissions).toEqual([
      {
        id: 'submission-1',
        status: 'uploaded',
        bolagsverket_url: 'https://example.test/sign',
      },
    ])
  })
})
