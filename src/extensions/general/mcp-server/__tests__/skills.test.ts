/**
 * Tests for skills over MCP: registry, discovery tools, and resource exposure.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { tools } from '../server'
import { workflowSkills, findSkill, closestSkillSlugs, SKILL_URI_PREFIX, skillUri, __resetAtomCache } from '../skills'
import { toToolError } from '../tool-result'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

/** Build a supabase mock that satisfies the queries gnubok_list_skills issues:
 *   - agent_atom_registry (empty atom set, so only static workflows surface)
 *   - company_settings (entity_type + vat_registered, used by applicability filter)
 *   - employees (active count, used by applicability filter)
 *
 *  All test queries resolve to the same defaults: entity_type='aktiebolag'
 *  (the stored form, never the skill tag 'AB'), vat_registered=true, 1 active
 *  employee: so every applicability-filtered skill is included by default.
 *  Individual tests can override via the optional overrides parameter.
 *
 *  A dispatched call also reads the person's membership of the key's default
 *  company: an owner's, unless `overrides.role` says another.
 */
function makeSupabaseWithEmptyAtomRegistry(
  rows: unknown[] = [],
  overrides: { entityType?: string | null; vatRegistered?: boolean; employeeCount?: number; role?: string } = {},
  refRow: unknown = null,
  companySkillRows: unknown[] = [],
  profileRows: unknown[] = [],
) {
  const entityType = overrides.entityType ?? 'aktiebolag'
  const vatRegistered = overrides.vatRegistered ?? true
  const employeeCount = overrides.employeeCount ?? 1

  return {
    from: vi.fn((table: string) => {
      // The own items' creators (resolveCreators).
      if (table === 'profiles') {
        return { select: vi.fn(() => ({ in: vi.fn().mockResolvedValue({ data: profileRows, error: null }) })) }
      }
      if (table === 'company_members') {
        const chain: Record<string, ReturnType<typeof vi.fn>> = {
          select: vi.fn(() => chain), eq: vi.fn(() => chain), is: vi.fn(() => chain),
          maybeSingle: vi.fn().mockResolvedValue({ data: { role: overrides.role ?? 'owner', companies: { archived_at: null, name: 'Test AB' } }, error: null }),
        }
        return chain
      }
      if (['company_skills', 'companies', 'agent_profiles'].includes(table)) {
        const chain: Record<string, ReturnType<typeof vi.fn>> = {
          select: vi.fn(() => chain), eq: vi.fn(() => chain), order: vi.fn(() => chain),
          range: vi.fn().mockResolvedValue({ data: table === 'company_skills' ? companySkillRows : [], error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: table === 'agent_profiles' ? { vertical_atoms: ['vertical/konsult-it'], modifier_atoms: [] } : null, error: null }),
        }
        return chain
      }
      if (table === 'company_settings') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: entityType === null ? null : { entity_type: entityType, vat_registered: vatRegistered },
                error: null,
              }),
            })),
          })),
        }
      }
      if (table === 'employees') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn().mockResolvedValue({ count: employeeCount, data: null, error: null }),
            })),
          })),
        }
      }
      // Default: agent_atom_registry. The same chain serves two query shapes:
      //   - loadAtomsAsSkills:   .eq().eq().is('parent_atom_id', null).order()  → resolves `rows`
      //   - loadReferenceById:   .eq('id').not('parent_atom_id','is',null).maybeSingle() → resolves `refRow`
      return {
        select: vi.fn(() => {
          const chain: Record<string, ReturnType<typeof vi.fn>> = {
            eq: vi.fn(() => chain),
            is: vi.fn(() => chain),
            not: vi.fn(() => chain),
            order: vi.fn().mockResolvedValue({ data: rows, error: null }),
            maybeSingle: vi.fn().mockResolvedValue({ data: refRow, error: null }),
          }
          return chain
        }),
      }
    }),
  }
}

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn().mockResolvedValue({
      userId: 'user-1',
      companyId: 'company-1',
      // Minimal scopes: list/load skill tools are intentionally unscoped.
      scopes: [],
    }),
    createServiceClientNoCookies: vi.fn(() => makeSupabaseWithEmptyAtomRegistry()),
  }
})

import { handleMcpRequest } from '../server'
import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'

// The aktiebok's fåmansföretag reading has its own tests (profile-knowledge); here every register is empty.
vi.mock('@/lib/bolaget/capital/famans', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/capital/famans')>()),
  aktiebokSuggestsFamansforetag: vi.fn(async () => false),
}))

/** Alias for the legacy workflow-only array. New code reads `workflowSkills`. */
const skills = workflowSkills

function mcpRequest(method: string, params?: Record<string, unknown>, id: number | string = 1): Request {
  return new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
}

async function parseResult(response: Response) {
  const json = await response.json()
  return json.result
}

describe('private skill discovery through the dispatcher', () => {
  it.each([true, false])('includes company instructions only when agent:read is granted (%s)', async (allowed) => {
    vi.clearAllMocks()
    const row = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Private workflow', description: 'Company-specific instructions', body: 'Private instructions.', share_status: 'private', atom_id: null, company_id: 'company-1', team_id: null }
    const db = makeSupabaseWithEmptyAtomRegistry([], {}, null, [row])
    vi.mocked(createServiceClientNoCookies).mockReturnValueOnce(db as never)
    vi.mocked(validateApiKey).mockResolvedValueOnce({ userId: 'user-1', companyId: 'company-1', scopes: allowed ? ['agent:read'] : [], mode: 'live', unattendedCommitLimit: null, allowedCompanyIds: null, readOnlyCompanyIds: null, serviceAccount: null })
    const result = await parseResult(await handleMcpRequest(mcpRequest('tools/call', { name: 'accounted_list_skills', arguments: {} })))
    expect(result.isError).not.toBe(true)
    const skills = JSON.parse(result.content[0].text).skills as { slug: string }[]
    expect(skills.some((skill) => skill.slug === `own/${row.id}`)).toBe(allowed)
    if (!allowed) expect(db.from).not.toHaveBeenCalledWith('company_skills')
  })

  it.each([
    ['owner', true],
    ['admin', true],
    ['member', true],
    ['viewer', true],
    ['invoicer', false],
    ['attester', false],
  ])("runs for the key's default company when none is named, for its %s: %s", async (role, reads) => {
    const row = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Private workflow', description: 'Company-specific instructions', body: 'Private instructions.', share_status: 'private', atom_id: null, company_id: 'company-1', team_id: null }
    const call = async (name: string, args: Record<string, unknown>) => {
      const db = makeSupabaseWithEmptyAtomRegistry([], { role }, null, [row])
      vi.mocked(createServiceClientNoCookies).mockReturnValueOnce(db as never)
      vi.mocked(validateApiKey).mockResolvedValueOnce({ userId: 'user-1', companyId: 'company-1', scopes: ['agent:read'], mode: 'live', unattendedCommitLimit: null, allowedCompanyIds: null, readOnlyCompanyIds: null, serviceAccount: null })
      const result = await parseResult(await handleMcpRequest(mcpRequest('tools/call', { name, arguments: args })))
      const tables = vi.mocked(db.from).mock.calls.map(([table]) => table)
      return { isError: result.isError === true, answer: JSON.parse(result.content[0].text), tables }
    }

    const listed = await call('accounted_list_skills', {})
    expect(listed.isError).toBe(false)
    expect(listed.answer.company_context).toEqual(
      reads ? { entity_type: 'aktiebolag', has_employees: true, vat_registered: true } : { entity_type: null, has_employees: false, vat_registered: false },
    )
    expect((listed.answer.skills as { slug: string }[]).some((skill) => skill.slug === `own/${row.id}`)).toBe(reads)

    const loaded = await call('accounted_load_skill', { slug: `own/${row.id}` })
    expect(loaded.isError).toBe(!reads)
    for (const table of ['company_settings', 'employees', 'company_skills']) {
      expect(listed.tables.includes(table), table).toBe(reads)
    }
    expect(loaded.tables.includes('company_skills')).toBe(reads)
  })
})

describe('Skills registry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAtomCache()
  })

  it('exports a non-empty workflowSkills array', () => {
    expect(skills.length).toBeGreaterThanOrEqual(5)
  })

  it('every skill has unique slug', () => {
    const slugs = skills.map((s) => s.slug)
    expect(new Set(slugs).size).toBe(slugs.length)
  })

  it('every skill body is non-trivial and contains a Tools section', () => {
    for (const s of skills) {
      expect(s.body.length, `skill ${s.slug} body length`).toBeGreaterThan(500)
      expect(s.body, `skill ${s.slug} should have a ## Tools section`).toMatch(/## Tools/i)
    }
  })

  it('every skill has the expected metadata shape', () => {
    for (const s of skills) {
      expect(s.slug).toMatch(/^[a-z0-9-]+$/)
      expect(s.name).toBeTruthy()
      expect(s.summary.length).toBeGreaterThan(20)
      expect(s.summary.length).toBeLessThan(200)
      expect(Array.isArray(s.tags)).toBe(true)
      expect(s.tags.length).toBeGreaterThan(0)
      expect(s.tier).toBe('workflow')
    }
  })

  it('describes Peppol sending truthfully: gated per company, never absent (#546)', () => {
    const invoiceComplianceAtom = readFileSync(
      join(process.cwd(), '.claude/skills/swedish-invoice-compliance/SKILL.md'),
      'utf8',
    )
    const allBodies = [...skills.map((skill) => skill.body), invoiceComplianceAtom].join('\n')

    // The release-pinned EN 16931 validation stack is still open (docs/PEPPOL_FOUNDATION.md),
    // so no text may claim Accounted validates against it.
    expect(allBodies).not.toMatch(/Accounted\s+(?:renders|generates|produces|validates)[^.\n]*EN\s*16931/i)
    // Peppol send is live behind a per-company access grant (app/api/invoices/[id]/peppol/send).
    // A text must not claim a gated capability is absent; say gated instead.
    // The patterns take the capability as subject (active, passive and adjective forms) so that
    // the true statement "a v1 or MCP Peppol send action is not yet available" stays legal.
    const capabilityAbsentPatterns = [
      /(?:does not|doesn't|cannot|can't)[^.\n]*(?:send|deliver|generate)[^.\n]*Peppol/i,
      /Peppol\s+(?:invoices?|e-invoices?|documents?|send(?:ing)?|delivery)\s+(?:is|are|has|have)\s+(?:not|never)\b[^.\n]*\b(?:sent|delivered|generated|built|implemented|available|supported|possible)\b/i,
    ]
    for (const pattern of capabilityAbsentPatterns) {
      expect(allBodies).not.toMatch(pattern)
      // Forbidden: the pre-#546 wording in its active, passive and adjective forms.
      expect(
        [
          'It does not generate e-invoice XML or deliver invoices through Peppol.',
          'Peppol invoices are not generated or sent by Accounted.',
          'Peppol sending has not been built.',
          'Peppol sending is not yet available.',
        ].some((claim) => pattern.test(claim)),
      ).toBe(true)
      // Legal: the v1 :send/:mark-sent descriptions say the agent verb is missing, not the capability.
      expect('a v1 or MCP Peppol send action is not yet available').not.toMatch(pattern)
    }
    // The agent verb exists since the operation registry's wave 4: the texts name the right tool
    // (gnubok_send_invoice_peppol), never an invented one.
    expect(allBodies).not.toMatch(/gnubok_send_peppol\b|gnubok_peppol_send/i)

    const truthfulSkills = ['invoicing-rules', 'customer-onboarding'].map((slug) => {
      const skill = skills.find((candidate) => candidate.slug === slug)
      expect(skill, `skill ${slug}`).toBeTruthy()
      return skill!
    })
    // The discovery surface (gnubok_list_skills) must not frame e-invoicing as external either.
    for (const skill of truthfulSkills) {
      expect(skill.summary).not.toMatch(/external e-invoic/i)
    }
    expect(truthfulSkills[0].summary).toMatch(/Peppol/)

    const truthfulTexts = [...truthfulSkills.map((skill) => skill.body), invoiceComplianceAtom]
    for (const text of truthfulTexts) {
      // Where it lives, and that it is gated per company (with the English label for en-locale users).
      expect(text).toMatch(/invoice page in the dashboard/i)
      expect(text).toMatch(/(?:gated|access)[^.\n]*per company|per[- ]company[^.\n]*(?:access|gated)/i)
      expect(text).toContain('Inställningar > Källor > E-faktura via Peppol (Settings > Sources > E-invoicing via Peppol)')
      expect(text).toMatch(/send cap/i)
      // The restrictions agents must not over-promise past (lib/invoices/peppol-bis-billing.ts).
      // Every legal form with an organisationsnummer sends; only enskild firma, whose org number
      // is the owner's personnummer, waits for GLN (product decision 2026-09-29).
      expect(text).toMatch(/organisationsnummer/i)
      expect(text).toMatch(/enskild firma/i)
      expect(text).not.toMatch(/aktiebolag senders|must be an aktiebolag/i)
      expect(text).toMatch(/standard invoices only|no credit notes/i)
      expect(text).toMatch(/SEK/)
      expect(text).toMatch(/6, 12 or 25 %/)
      expect(text).toMatch(/no reverse charge/i)
      expect(text).toMatch(/no ROT\/RUT deductions/i)
      expect(text).toMatch(/Er referens/)
      // The agent-callable send verb, staged for a person to approve.
      expect(text).toContain('gnubok_send_invoice_peppol')
      // A successful dashboard send issues the invoice; mark-sent is only the issuance-failure recovery.
      expect(text).toMatch(/successful dashboard Peppol send issues the invoice itself/i)
      expect(text).toMatch(/could not be marked as sent/i)
      // The fallback path stays documented for companies without access.
      expect(text).toMatch(/external e-invoice provider/i)
      expect(text).toContain('gnubok_mark_invoice_as_sent')
      // The exporter refuses personnummer-based BUYER identifiers too (prepareParty('buyer') in
      // peppol-bis-billing.ts), so an enskild firma customer must not be promised a send.
      expect(text).toMatch(/(?:buyer|customer)[^.\n]*personnummer/i)
      // The mark-sent recovery applies to the still-draft invoice only: INVOICE_MARK_SENT_REPAIR_REQUIRED
      // leaves the invoice sent with the verifikat posted, and a second mark-sent returns 409.
      expect(text).toMatch(/still-draft invoice/i)
    }

    // The numbered workflow must route an e-invoice customer to the Peppol section from Step 4
    // itself, so an agent reading top-down never reaches the external-provider fallback first.
    const invoicingRules = truthfulSkills[0].body
    expect(invoicingRules).toMatch(/### Step 4: Send[\s\S]*?Peppol[\s\S]*?### Step 5/)
    // Kontantmetod and defer_invoice_booking companies get no verifikat at issue (Step 3 says the same).
    expect(invoicingRules).toMatch(/issues the invoice itself \(number, status, and the verifikat under faktureringsmetoden\)/)

    // The v1 :send / :mark-sent descriptions (source of skills/accounted-api/references/invoices.md)
    // are the fourth and fifth corrected surfaces; apiskill:check only detects generated-vs-source
    // drift, so the truthful claim is pinned here on the route source itself.
    const v1RouteTexts = [
      'app/api/v1/companies/[companyId]/invoices/[id]/send/route.ts',
      'app/api/v1/companies/[companyId]/invoices/[id]/mark-sent/route.ts',
    ].map((relativePath) => readFileSync(join(process.cwd(), 'src', relativePath), 'utf8'))
    for (const text of v1RouteTexts) {
      for (const pattern of capabilityAbsentPatterns) {
        expect(text).not.toMatch(pattern)
      }
      // The pre-#546 framing listed Peppol as an external channel next to postal mail.
      expect(text).not.toMatch(/\(Peppol, postal/)
      expect(text).toMatch(/send-peppol/)
      expect(text).toMatch(/per-company access grant/)
      expect(text).toContain('Inställningar > Källor > E-faktura via Peppol (Settings > Sources > E-invoicing via Peppol)')
      expect(text).toMatch(/senders whose org number is not a personnummer \(every legal form except enskild firma\), standard invoices only/)
      expect(text).toMatch(/buyers whose org number is not a personnummer/)
      expect(text).toMatch(/could not be marked as sent/)
    }
  })

  it('limits the kreditfaktura offset by link to invoices in SEK (crm#1059)', () => {
    const body = skills.find((s) => s.slug === 'kreditfaktura-process')!.body
    const offsetStep = body.split('\n').find((line) => line.startsWith('5. **Offset instead of refund**'))
    expect(offsetStep).toBeDefined()

    // On a foreign-currency invoice the link falls back to kronor, settles the whole remaining
    // amount and books a real amount difference as kursdifferens, so the step stops at SEK.
    expect(offsetStep).toMatch(/invoices in SEK only/)
    expect(offsetStep).toMatch(/When the kreditfaktura and the new invoice are both in SEK[^.]*, stage `gnubok_link_invoice_to_voucher\(/)
    expect(offsetStep).toMatch(/If either is in another currency, do not offset by link: hand the offset over to the user\./)
    expect(offsetStep).toMatch(/kursdifferens \(7960\/3960\)/)

    // Both refusals are hand-over signals, never something to retry around.
    const handOver = offsetStep!.slice(offsetStep!.indexOf('Hand the offset over too'))
    expect(handOver).toContain('`LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING`')
    expect(handOver).toContain('`LINK_VOUCHER_CURRENCY_MISMATCH`')

    // The stop conditions and the tool list repeat the limit.
    const stopConditions = body.slice(body.indexOf('## Stop conditions'), body.indexOf('## Rules'))
    expect(stopConditions).toMatch(/an offset the link cannot record \([^)]*in another currency than SEK\)/)
    expect(body).toContain('`gnubok_link_invoice_to_voucher` (offset a kreditfaktura against a new invoice, both in SEK, staged)')
  })

  it('findSkill resolves the workflow skill or null (sync workflow lookup)', async () => {
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    expect(await findSkill('month-end-close', supabase as never)).toBeTruthy()
    expect(await findSkill('does-not-exist', supabase as never)).toBeNull()
  })

  it('skillUri uses the Accounted://skill/ prefix; atom slugs are URL-encoded', () => {
    expect(skillUri('foo')).toBe('Accounted://skill/foo')
    expect(skillUri('vertical/konsult-it')).toBe('Accounted://skill/vertical%2Fkonsult-it')
    expect(SKILL_URI_PREFIX).toBe('Accounted://skill/')
  })
})

describe('gnubok_list_skills tool', () => {
  beforeEach(() => {
    __resetAtomCache()
  })

  it('is registered with correct annotations and no scope requirement', () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')
    expect(tool).toBeDefined()
    expect(tool?.annotations.readOnlyHint).toBe(true)
    expect(tool?.annotations.idempotentHint).toBe(true)
  })

  it('returns all workflow skills when called with no args (empty atom registry)', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<{ slug: string; name: string; summary: string; tags: string[]; tier: string }>
      count: number
    }
    expect(result.count).toBe(skills.length)
    expect(result.skills.every((s) => s.slug && s.name && s.summary && s.tier === 'workflow')).toBe(true)
    // Body should NOT be returned by list (token saving).
    expect((result.skills[0] as Record<string, unknown>).body).toBeUndefined()
  })

  it('filters by tag', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    const result = (await tool.execute({ tag: 'vat' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<{ slug: string; tags: string[] }>
      count: number
    }
    expect(result.count).toBeGreaterThan(0)
    for (const s of result.skills) {
      expect(s.tags.map((t) => t.toLowerCase())).toContain('vat')
    }
  })

  it('filters by tier=workflow (excludes atoms when both present)', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    const result = (await tool.execute({ tier: 'workflow' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<{ tier: string }>
      count: number
    }
    expect(result.count).toBeGreaterThan(0)
    for (const s of result.skills) {
      expect(s.tier).toBe('workflow')
    }
  })

  it('filters by tier=horizontal/vertical/modifier (returns empty when no atoms)', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    for (const tier of ['horizontal', 'vertical', 'modifier']) {
      const result = (await tool.execute({ tier }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
        count: number
      }
      expect(result.count).toBe(0)
    }
  })

  it('surfaces registry atoms alongside workflow skills', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    // Body path points at a real SKILL.md on disk (seeded by Phase 3).
    const supabase = makeSupabaseWithEmptyAtomRegistry([
      {
        id: 'vertical/konsult-it',
        tier: 'vertical',
        title: 'IT-konsult & systemutvecklare (SNI 62)',
        description: 'Konsult-IT description',
        sni_prefixes: ['62.01'],
        body_path: '.claude/skills/industry/konsult-it/SKILL.md',
      },
    ])
    const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<{ slug: string; tier: string }>
      count: number
    }
    expect(result.count).toBe(skills.length + 1)
    expect(result.skills.find((s) => s.slug === 'vertical/konsult-it')?.tier).toBe('vertical')
  })

  it('applicability filter hides AB-only skills for EF companies', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const supabase = makeSupabaseWithEmptyAtomRegistry([], { entityType: 'enskild_firma', employeeCount: 0, vatRegistered: true })
    const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<{ slug: string }>
      hidden_count: number
      company_context: { entity_type: string | null; has_employees: boolean; vat_registered: boolean }
    }
    const slugs = result.skills.map((s) => s.slug)
    expect(slugs).not.toContain('year-end-close') // AB-only
    expect(slugs).not.toContain('payroll-monthly') // requires employees
    expect(slugs).toContain('month-end-close')
    expect(slugs).toContain('invoicing-rules')
    expect(slugs).toContain('quarterly-vat-review') // vat_registered=true
    expect(result.hidden_count).toBeGreaterThan(0)
    expect(result.company_context).toEqual({ entity_type: 'enskild_firma', has_employees: false, vat_registered: true })
  })

  it.each([
    ['aktiebolag', true],
    ['enskild_firma', false],
    ['ideell_forening', false],
  ] as const)('shows the AB-only year-end close and årsredovisning to %s: %s', async (entityType, shown) => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const supabase = makeSupabaseWithEmptyAtomRegistry([], { entityType })
    const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<{ slug: string }>
      hidden_count: number
      company_context: { entity_type: string | null }
    }
    const slugs = result.skills.map((s) => s.slug)
    expect(slugs.includes('year-end-close')).toBe(shown)
    expect(slugs.includes('arsredovisning')).toBe(shown)
    // Skills tagged 'both' show for every form, a förening included.
    expect(slugs).toContain('month-end-close')
    expect(slugs).toContain('payroll-monthly')
    expect(result.hidden_count).toBe(shown ? 0 : 2)
    expect(result.company_context.entity_type).toBe(entityType)
  })

  it('include_all=true bypasses applicability filter', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const supabase = makeSupabaseWithEmptyAtomRegistry([], { entityType: 'enskild_firma', employeeCount: 0, vatRegistered: false })
    const filtered = (await tool.execute({}, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      count: number
      hidden_count: number
    }
    const unfiltered = (await tool.execute({ include_all: true }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      count: number
      hidden_count: number
    }
    expect(unfiltered.count).toBe(filtered.count + filtered.hidden_count)
    expect(unfiltered.hidden_count).toBe(0)
  })

  it('tier=vertical filter returns only verticals', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const supabase = makeSupabaseWithEmptyAtomRegistry([
      {
        id: 'vertical/konsult-it',
        tier: 'vertical',
        title: 'Konsult-IT',
        description: 'desc',
        sni_prefixes: ['62.01'],
        body_path: '.claude/skills/industry/konsult-it/SKILL.md',
      },
    ])
    const result = (await tool.execute({ tier: 'vertical' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<{ slug: string; tier: string }>
      count: number
    }
    expect(result.count).toBe(1)
    expect(result.skills[0].slug).toBe('vertical/konsult-it')
  })

  it('says whether each own item is a workflow, knowledge or an analysis, and marks Accounted analyses', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const own = (n: number, kind?: 'workflow' | 'rules' | 'analysis') => ({
      id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${n}`, name: `Own ${n}`, description: 'd', body: 'Steps.', share_status: 'private',
      atom_id: null, company_id: 'company-1', team_id: null, ...(kind ? { kind } : {}),
    })
    const supabase = makeSupabaseWithEmptyAtomRegistry([], {}, null, [own(1, 'workflow'), own(2, 'rules'), own(3, 'analysis'), own(4)])
    const result = (await tool.execute({ include_all: true, __keyScopes: ['agent:read'] }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<{ slug: string; tier: string; item_kind?: string }>
    }
    const kindOf = (slug: string) => result.skills.find((s) => s.slug === slug)?.item_kind
    expect([1, 2, 3, 4].map((n) => kindOf(`own/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${n}`))).toEqual(['workflow', 'rules', 'analysis', 'workflow'])
    expect(kindOf('analys-kassaprognos')).toBe('analysis')
    // A curated workflow has no kind to tell apart, so it carries none.
    expect(result.skills.find((s) => s.slug === 'month-end-close')).not.toHaveProperty('item_kind')
  })

  it('says who saved each own item, by name only', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_skills')!
    const own = (n: number, createdBy: string) => ({
      id: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${n}`, name: `Own ${n}`, description: 'd', body: 'Steps.', share_status: 'private',
      atom_id: null, company_id: 'company-1', team_id: null, created_by: createdBy,
    })
    const supabase = makeSupabaseWithEmptyAtomRegistry([], {}, null, [own(1, 'u-anna'), own(2, 'u-gone'), own(3, 'u-noname')], [
      { id: 'u-anna', full_name: 'Anna Andersson', deleted_at: null, anonymized_at: null },
      { id: 'u-gone', full_name: null, deleted_at: '2026-10-01T00:00:00Z', anonymized_at: '2026-10-01T00:00:00Z' },
      { id: 'u-noname', full_name: null, deleted_at: null, anonymized_at: null },
    ])
    const result = (await tool.execute({ include_all: true, __keyScopes: ['agent:read'] }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      skills: Array<Record<string, unknown> & { slug: string }>
    }
    const item = (n: number) => result.skills.find((s) => s.slug === `own/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${n}`)
    expect(item(1)).toMatchObject({ created_by: 'Anna Andersson' })
    expect(item(2)).toMatchObject({ created_by_deleted: true })
    expect(item(2)).not.toHaveProperty('created_by')
    expect(item(3)).not.toHaveProperty('created_by')
    expect(item(3)).not.toHaveProperty('created_by_deleted')
    // A curated workflow has no creator.
    expect(result.skills.find((s) => s.slug === 'month-end-close')).not.toHaveProperty('created_by')
  })
})

describe('gnubok_load_skill tool', () => {
  beforeEach(() => {
    __resetAtomCache()
  })

  it('is registered', () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')
    expect(tool).toBeDefined()
  })

  it('returns full body for a valid workflow slug', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    const result = (await tool.execute({ slug: 'month-end-close' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      slug: string
      name: string
      tier: string
      body: string
    }
    expect(result.slug).toBe('month-end-close')
    expect(result.tier).toBe('workflow')
    expect(result.body).toContain('# Month-End Close')
    expect(result.body).toContain('## Tools')
  })

  it('throws structured error for unknown slug', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    await expect(
      tool.execute({ slug: 'nonexistent-skill' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
    ).rejects.toThrow(/Skill not found.*Available skills/)
  })

  // A plain Error answered UNKNOWN_ERROR, "Något gick fel. Försök igen.",
  // for a slug no retry finds (18 calls in 30 days).
  it('answers NOT_FOUND with the closest slugs first and the full list kept', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    const err = await tool
      .execute({ slug: 'payroll' }, 'company-1', 'user-1', makeSupabaseWithEmptyAtomRegistry() as never, { type: 'api_key' })
      .then(() => null, (e: unknown) => e)
    const { error } = toToolError(err)
    expect(error).toMatchObject({ code: 'NOT_FOUND', retryable: false, remediation: { tool: 'gnubok_list_skills' } })
    expect(error.message_en).toMatch(/^Skill not found: "payroll"\. Closest: payroll-monthly\. Available skills: .*month-end-close/)
    expect(error.message_sv).toBe('Det gick inte att hitta. Det kan ha tagits bort: ladda om sidan.')
  })

  it('says an own/ draft waits for a person to add it, instead of not found', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    const id = '00000000-0000-4000-8000-0000000000aa'
    const draft = { id, company_id: 'company-1', team_id: null, atom_id: null, name: 'Momsrutiner', description: '', body: '# Momsrutiner', share_status: 'private', created_by: 'user-1', updated_at: '2026-11-01T00:00:00Z', reviewed_at: null, published_atom_id: null, draft: true, kind: 'rules' }
    const err = await tool
      .execute({ slug: `own/${id}` }, 'company-1', 'user-1', makeSupabaseWithEmptyAtomRegistry([], {}, null, [draft]) as never, { type: 'api_key' })
      .then(() => null, (e: unknown) => e)
    const { error } = toToolError(err)
    expect(error).toMatchObject({ code: 'NOT_FOUND', remediation: { description: expect.stringContaining('Instruktioner (/skills)') } })
    expect(error.message_en).toContain('is a draft')
  })

  it('throws when slug is missing or empty', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    await expect(
      tool.execute({ slug: '' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
    ).rejects.toThrow(/slug is required/)
  })

  it('refuses an own/ slug to a key without agent:read, however the dispatcher read it', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    const supabase = makeSupabaseWithEmptyAtomRegistry()
    await expect(
      tool.execute({ slug: ' own/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', __keyScopes: ['reports:read'] }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE', message: expect.stringContaining('agent:read') })
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('resolves an atom slug from the registry and returns its DB body', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    const supabase = makeSupabaseWithEmptyAtomRegistry([
      {
        id: 'vertical/konsult-it',
        tier: 'vertical',
        title: 'Konsult-IT',
        description: 'desc',
        sni_prefixes: ['62.01'],
        // Body now comes from the DB column, not disk. The frontmatter must be
        // preserved verbatim (the composer/system-prompt rely on the `id:` line).
        body: '---\nid: vertical/konsult-it\ntier: vertical\n---\n\n# Konsult-IT (loaded from DB)',
        body_path: '.claude/skills/industry/konsult-it/SKILL.md',
      },
    ])
    const result = (await tool.execute({ slug: 'vertical/konsult-it' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as {
      slug: string
      tier: string
      body: string
    }
    expect(result.slug).toBe('vertical/konsult-it')
    expect(result.tier).toBe('vertical')
    // Frontmatter preserved, and the body is the DB value (not the on-disk file).
    expect(result.body).toContain('id: vertical/konsult-it')
    expect(result.body).toContain('loaded from DB')
  })

  it('resolves a reference child by id even though it is hidden from the listed atom set', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    // Listed atoms (loadAtomsAsSkills) is empty: the reference is only reachable
    // via loadReferenceById, which findSkill falls back to.
    const supabase = makeSupabaseWithEmptyAtomRegistry([], {}, {
      id: 'horizontal/swedish-vat/vat-compliance-reference',
      tier: 'horizontal',
      title: 'Swedish VAT (Moms) Complete Compliance Reference',
      description: 'desc',
      sni_prefixes: [],
      body: '# Swedish VAT (Moms) Complete Compliance Reference\n\nDeep reference body.',
      body_path: '.claude/skills/swedish-vat/references/vat-compliance-reference.md',
      is_active: true,
      mcp_exposed: true,
      parent_atom_id: 'horizontal/swedish-vat',
    })
    const result = (await tool.execute(
      { slug: 'horizontal/swedish-vat/vat-compliance-reference' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' },
    )) as { slug: string; tier: string; tags: string[]; body: string }
    expect(result.slug).toBe('horizontal/swedish-vat/vat-compliance-reference')
    expect(result.tier).toBe('horizontal')
    expect(result.tags).toContain('reference')
    expect(result.body).toContain('Deep reference body.')
  })

  it('does not resolve a reference whose curation switch (mcp_exposed) is off', async () => {
    const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
    const supabase = makeSupabaseWithEmptyAtomRegistry([], {}, {
      id: 'horizontal/swedish-vat/vat-compliance-reference',
      tier: 'horizontal',
      title: 'x',
      description: 'desc',
      sni_prefixes: [],
      body: '# body',
      body_path: '.claude/skills/swedish-vat/references/vat-compliance-reference.md',
      is_active: true,
      mcp_exposed: false,
      parent_atom_id: 'horizontal/swedish-vat',
    })
    await expect(
      tool.execute(
        { slug: 'horizontal/swedish-vat/vat-compliance-reference' },
        'company-1', 'user-1', supabase as never, { type: 'api_key' },
      ),
    ).rejects.toThrow(/Skill not found/)
  })

  it('skips an atom whose body is null in the DB (no on-disk fallback in prod)', async () => {
    const prev = process.env.NODE_ENV
    // Force the prod path so the dev disk-fallback is disabled.
    process.env.NODE_ENV = 'production'
    try {
      const tool = tools.find((t) => t.name === 'gnubok_load_skill')!
      const supabase = makeSupabaseWithEmptyAtomRegistry([
        {
          id: 'vertical/konsult-it',
          tier: 'vertical',
          title: 'Konsult-IT',
          description: 'desc',
          sni_prefixes: ['62.01'],
          body: null,
          body_path: '.claude/skills/industry/konsult-it/SKILL.md',
        },
      ])
      // The atom is skipped (empty body), so the slug is not found.
      await expect(
        tool.execute({ slug: 'vertical/konsult-it' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      ).rejects.toThrow()
    } finally {
      process.env.NODE_ENV = prev
    }
  })
})

describe('gnubok_create_skill tool', () => {
  const tool = () => tools.find((t) => t.name === 'gnubok_create_skill')!
  function insertMock(id = 'skill-1') {
    const single = vi.fn().mockResolvedValue({ data: { id }, error: null })
    const insert = vi.fn(() => ({ select: vi.fn(() => ({ single })) }))
    return { supabase: { from: vi.fn(() => ({ insert })) }, insert }
  }
  const args = { name: 'Månadens fakturor', description: 'Varje månad går AI:n igenom leverantörsfakturorna.', steps: ['Hämta fakturorna.', 'Kolla momsen.'], rules: ['Flagga fel moms.'], told: 'Gå igenom fakturorna varje månad.' }

  it('is scoped to agent:write', async () => {
    const { TOOL_SCOPE_MAP } = await import('@/lib/auth/scope-catalog')
    expect(TOOL_SCOPE_MAP.gnubok_create_skill).toBe('agent:write')
  })

  it('saves a private company skill as a draft with the standing rules and returns its slug', async () => {
    const { supabase, insert } = insertMock()
    const result = await tool().execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
    expect(result).toEqual({ company_skill_id: 'skill-1', slug: 'own/skill-1' })
    const row = (insert.mock.calls[0] as unknown[])[0] as Record<string, string | null>
    expect(row).toMatchObject({ company_id: 'company-1', team_id: null, created_by: 'user-1', atom_id: null, kind: 'workflow', name: 'Månadens fakturor', draft: true })
    expect(row.body).toContain('1. Hämta fakturorna.\n2. Kolla momsen.')
    expect(row.body).toContain('- Inget bokförs, skickas eller lämnas in utan att användaren har godkänt det i Accounted.')
  })

  it('writes English headings when asked', async () => {
    const { supabase, insert } = insertMock()
    await tool().execute({ ...args, language: 'en' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
    expect(((insert.mock.calls[0] as unknown[])[0] as { body: string }).body).toContain('## Steps')
  })

  it('rejects a skill without steps and writes nothing', async () => {
    const { supabase, insert } = insertMock()
    await expect(tool().execute({ ...args, steps: [] }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })).rejects.toThrow()
    expect(insert).not.toHaveBeenCalled()
  })

  it('saves knowledge and an analysis as text, with their kind', async () => {
    for (const kind of ['rules', 'analysis'] as const) {
      const { supabase, insert } = insertMock()
      await tool().execute({ kind, name: 'Kundluncher', description: 'Hur vi bokför luncher med kunder.', text: 'Bokas på 6072.\n\nSkriv deltagarna i texten.' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      const row = (insert.mock.calls[0] as unknown[])[0] as Record<string, string | boolean | null>
      expect(row).toMatchObject({ kind, name: 'Kundluncher', draft: true })
      expect(row.body).toBe('# Kundluncher\n\nHur vi bokför luncher med kunder.\n\nBokas på 6072.\n\nSkriv deltagarna i texten.\n')
    }
  })

  it('rejects knowledge without text, and unknown fields, and writes nothing', async () => {
    const { supabase, insert } = insertMock()
    await expect(tool().execute({ kind: 'rules', name: 'Tom', description: 'Inget här.' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })).rejects.toThrow()
    await expect(tool().execute({ ...args, extra: true }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })).rejects.toThrow()
    expect(insert).not.toHaveBeenCalled()
  })

  it('says what a save needs and the limits the refusal applies', async () => {
    // Agents were refused for an item without steps or text, more than ten
    // rules, and steps or rules over 200 characters, none of which the
    // listed tool said.
    expect(tool().description).toContain('steps for a workflow (default kind), else text; max 12 steps, 10 rules, 200 chars each.')

    const { supabase: emptySupabase, insert: noInsert } = insertMock()
    for (const input of [
      { name: 'Utan steg', description: 'Ett arbetsflöde.', text: 'Steg som text.' },
      { kind: 'rules', name: 'Utan text', description: 'Kunskap.', rules: ['Regel.'] },
    ]) {
      await expect(tool().execute(input, 'company-1', 'user-1', emptySupabase as never, { type: 'api_key' })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('A workflow needs steps; knowledge and an analysis need text'),
      })
    }
    expect(noInsert).not.toHaveBeenCalled()

    const line = 'x'.repeat(200)
    const save = (input: Record<string, unknown>) => {
      const { supabase, insert } = insertMock()
      return { insert, done: tool().execute(input, 'company-1', 'user-1', supabase as never, { type: 'api_key' }) }
    }
    for (const [input, field] of [
      [{ ...args, steps: Array(13).fill('Steg.') }, 'steps'],
      [{ ...args, steps: [`${line}x`] }, 'steps.0'],
      [{ ...args, rules: Array(11).fill('Regel.') }, 'rules'],
      [{ ...args, rules: [`${line}x`] }, 'rules.0'],
    ] as const) {
      const { insert, done } = save(input)
      await expect(done).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [expect.objectContaining({ field })] })
      expect(insert).not.toHaveBeenCalled()
    }
    const { insert, done } = save({ ...args, steps: Array(12).fill(line), rules: Array(10).fill(line) })
    await expect(done).resolves.toEqual({ company_skill_id: 'skill-1', slug: 'own/skill-1' })
    expect(insert).toHaveBeenCalledOnce()
  })

  it('is loadable as the create-skill workflow', async () => {
    const body = (await findSkill('create-skill'))?.body
    expect(body).toContain('gnubok_create_skill')
    expect(body).toContain('`kind`')
  })

  // crm#1506: an agent could save an own item but never change or remove it.
  describe('replace and delete an own item', () => {
    const ID = '7c5314a6-ec58-4439-8dea-da98fc3ca4dd'
    const ownRow = { id: ID, atom_id: null, share_status: 'private' }
    const run = (input: Record<string, unknown>, supabase: unknown) =>
      tool().execute(input, 'company-1', 'user-1', supabase as never, { type: 'api_key' })

    it('declares the id and delete flag, and that it can delete', () => {
      const properties = tool().inputSchema.properties as Record<string, unknown>
      expect(properties.company_skill_id).toEqual({ type: 'string' })
      expect(properties.delete).toEqual({ type: 'boolean' })
      expect(tool().annotations.destructiveHint).toBe(true)
      expect(tool().keywords).toEqual(expect.arrayContaining(['update', 'delete']))
    })

    it('replaces the content under the same id and returns it to draft', async () => {
      const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
      enqueueMany([{ data: ownRow }, { data: { id: ID } }])
      const result = await run({ ...args, company_skill_id: `own/${ID}`, steps: ['Hämta fakturorna.', 'Kolla momsen.', 'Kolla förfallodatum.'] }, supabase)
      expect(result).toEqual({ company_skill_id: ID, slug: `own/${ID}` })
      const row = findCall('company_skills', 'update')![0] as Record<string, unknown>
      expect(row).toMatchObject({ kind: 'workflow', name: 'Månadens fakturor', draft: true })
      expect(row.body).toContain('3. Kolla förfallodatum.')
      // Never an insert, and only this company's own private row.
      expect(findCall('company_skills', 'insert')).toBeUndefined()
      expect(findCalls('company_skills', 'eq')).toEqual(expect.arrayContaining([['id', ID], ['company_id', 'company-1'], ['share_status', 'private']]))
      expect(findCall('company_skills', 'is')).toEqual(['atom_id', null])
    })

    it('deletes an own item and the knowledge chosen for it', async () => {
      const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
      enqueueMany([{ data: ownRow }, { data: { id: ID } }, { data: null }])
      const result = await run({ company_skill_id: ID, delete: true }, supabase)
      expect(result).toEqual({ company_skill_id: ID, slug: `own/${ID}`, deleted: true })
      expect(findCall('company_skills', 'delete')).toEqual([])
      expect(findCalls('company_skills', 'eq')).toEqual(expect.arrayContaining([['id', ID], ['company_id', 'company-1'], ['share_status', 'private']]))
      expect(findCall('company_skills', 'is')).toEqual(['atom_id', null])
      expect(findCalls('company_agent_knowledge', 'eq')).toEqual([['company_id', 'company-1'], ['agent_id', `own/${ID}`]])
    })

    it('refuses a catalog row, another company\'s item and a missing one as NOT_FOUND, and writes nothing', async () => {
      for (const found of [{ ...ownRow, atom_id: 'workflow/month-end-close' }, null]) {
        for (const input of [{ ...args, company_skill_id: ID }, { company_skill_id: ID, delete: true }]) {
          const { supabase, enqueue, findCall } = createQueuedMockSupabase()
          enqueue({ data: found })
          await expect(run(input, supabase)).rejects.toMatchObject({ code: 'NOT_FOUND' })
          expect(findCall('company_skills', 'update')).toBeUndefined()
          expect(findCall('company_skills', 'delete')).toBeUndefined()
        }
      }
    })

    it('refuses an item shared with the community as CONFLICT, and writes nothing', async () => {
      for (const input of [{ ...args, company_skill_id: ID }, { company_skill_id: ID, delete: true }]) {
        const { supabase, enqueue, findCall } = createQueuedMockSupabase()
        enqueue({ data: { ...ownRow, share_status: 'submitted' } })
        await expect(run(input, supabase)).rejects.toMatchObject({ code: 'CONFLICT' })
        expect(findCall('company_skills', 'update')).toBeUndefined()
        expect(findCall('company_skills', 'delete')).toBeUndefined()
      }
    })

    it('refuses a delete with content or without an id, and a malformed id, before any read', async () => {
      for (const input of [{ ...args, company_skill_id: ID, delete: true }, { delete: true }, { ...args, company_skill_id: 'own/not-a-uuid' }]) {
        const { supabase } = createQueuedMockSupabase()
        await expect(run(input, supabase)).rejects.toThrow()
        expect(supabase.from).not.toHaveBeenCalled()
      }
    })

    it('treats delete: false as an ordinary save', async () => {
      const { supabase, insert } = insertMock()
      await run({ ...args, delete: false }, supabase)
      expect(insert).toHaveBeenCalledTimes(1)
    })

    it('tells the agent in the workflow how to change and remove a saved item', async () => {
      const body = (await findSkill('create-skill'))?.body ?? ''
      expect(body).toContain('`company_skill_id`')
      expect(body).toContain('`delete: true`')
    })
  })
})

describe('Skills via MCP protocol', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Protocol tests use the createServiceClientNoCookies mock (empty registry):
    // reset the module-level atom cache so we don't see stragglers from
    // earlier tests in the file that populated the cache via direct execute().
    __resetAtomCache()
  })

  it('resources/list includes one entry per skill at Accounted://skill/<slug>', async () => {
    const res = await handleMcpRequest(mcpRequest('resources/list'))
    const result = await parseResult(res)
    const uris = result.resources.map((r: { uri: string }) => r.uri)
    for (const skill of skills) {
      expect(uris).toContain(skillUri(skill.slug))
    }
  })

  it('skill resources have the text/markdown mimeType', async () => {
    const res = await handleMcpRequest(mcpRequest('resources/list'))
    const result = await parseResult(res)
    const skillResources = result.resources.filter((r: { uri: string }) =>
      r.uri.startsWith(SKILL_URI_PREFIX)
    )
    expect(skillResources.length).toBe(skills.length)
    for (const r of skillResources) {
      expect(r.mimeType).toBe('text/markdown')
    }
  })

  it('resources/read returns the Markdown body for a skill URI', async () => {
    const res = await handleMcpRequest(
      mcpRequest('resources/read', { uri: 'Accounted://skill/quarterly-vat-review' })
    )
    const result = await parseResult(res)
    expect(result.contents).toHaveLength(1)
    expect(result.contents[0].uri).toBe('Accounted://skill/quarterly-vat-review')
    expect(result.contents[0].mimeType).toBe('text/markdown')
    expect(result.contents[0].text).toContain('# Quarterly VAT Review')
  })

  it('resources/read returns Resource not found for unknown skill slug', async () => {
    const res = await handleMcpRequest(
      mcpRequest('resources/read', { uri: 'Accounted://skill/does-not-exist' })
    )
    const json = await res.json()
    expect(json.error).toBeDefined()
    expect(json.error.message).toContain('Resource not found')
  })

  it('tools/list includes both skill tools', async () => {
    const res = await handleMcpRequest(mcpRequest('tools/list'))
    const result = await parseResult(res)
    const names = result.tools.map((t: { name: string }) => t.name)
    expect(names).toContain('gnubok_list_skills')
    expect(names).toContain('gnubok_load_skill')
  })
})

describe('closestSkillSlugs', () => {
  const SLUGS = [
    'bookkeep', 'month-end-close', 'quarterly-vat-review', 'year-end-close', 'invoicing-rules', 'payroll-monthly',
    'bank-reconciliation', 'reconcile-month', 'kvittojakten', 'kvittojakten-claude', 'horizontal/swedish-vat',
    'horizontal/swedish-payroll', 'horizontal/swedish-accounting-compliance', 'horizontal/swedish-year-end-closing',
    'horizontal/swedish-daily-bookkeeping',
  ]

  // The slugs agents sent in 30 days to 2026-11-08, and the skill each meant.
  it.each([
    ['payroll', 'payroll-monthly'],
    ['month-close', 'month-end-close'],
    ['year-end-closing', 'year-end-close'],
    ['invoicing', 'invoicing-rules'],
    ['agent/kvittojakten', 'kvittojakten'],
    ['horizontal/bank-reconciliation', 'bank-reconciliation'],
    ['swedish-vat', 'horizontal/swedish-vat'],
    ['swedish-accounting-compliance', 'horizontal/swedish-accounting-compliance'],
    ['horizontal/swedish-daily-bookkeeping/references/cost-types-and-underlag.md', 'horizontal/swedish-daily-bookkeeping'],
  ])('%s leads with %s', (wanted, first) => {
    expect(closestSkillSlugs(wanted, SLUGS)[0]).toBe(first)
  })

  it('names at most three and nothing for a slug that shares no word', () => {
    expect(closestSkillSlugs('vat-rules', SLUGS)).toHaveLength(3)
    expect(closestSkillSlugs('vat-rules', SLUGS)).toEqual(expect.arrayContaining(['horizontal/swedish-vat', 'quarterly-vat-review']))
    expect(closestSkillSlugs('stripe', SLUGS)).toEqual([])
    expect(closestSkillSlugs('own/00000000-0000-4000-8000-0000000000aa', SLUGS)).toEqual([])
  })
})
