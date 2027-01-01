import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
const serviceClient = vi.hoisted(() => ({ service: 'role' }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn(() => serviceClient) }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-a') }))
vi.mock('@/lib/agent-skills/catalog', () => ({ loadSkillCatalog: vi.fn(), loadCatalogSkill: vi.fn() }))
vi.mock('@/lib/agent-skills/company-skills', () => ({ loadCompanySkillRows: vi.fn() }))
// Work scheduled with after() runs once the response is sent; here it is collected and run by hand.
const later = vi.hoisted(() => ({ tasks: [] as Array<() => unknown> }))
vi.mock('next/server', async (original) => ({ ...(await original<typeof import('next/server')>()), after: (task: () => unknown) => { later.tasks.push(task) } }))
vi.mock('@/lib/agent-skills/community-notify', () => ({ notifyReviewersOfSubmission: vi.fn() }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn(() => ({ service: true })) }))
vi.mock('@/lib/domains/trusted-app-origin', () => ({ getCanonicalAppOrigin: () => 'https://app.accounted.se' }))
// Sharing is held back from release by COMMUNITY_OPEN; the submit tests below run with it open.
const community = vi.hoisted(() => ({ open: true }))
vi.mock('@/lib/agent-skills/agents', async (original) => ({ ...(await original<object>()), get COMMUNITY_OPEN() { return community.open } }))
import { requireAuth } from '@/lib/auth/require-auth'
import { requireWritePermission } from '@/lib/auth/require-write'
import { loadSkillCatalog, loadCatalogSkill } from '@/lib/agent-skills/catalog'
import { loadCompanySkillRows } from '@/lib/agent-skills/company-skills'
import { notifyReviewersOfSubmission } from '@/lib/agent-skills/community-notify'
import { GET, POST } from '../route'
import { PATCH, DELETE } from '../[id]/route'

const { supabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()
const id = '00000000-0000-4000-8000-000000000001'
const params = { params: Promise.resolve({ id }) }
const staticParams = { params: Promise.resolve({}) }
const request = (method: string, body?: unknown, query = '') => new Request(`http://localhost/api/skills${query}`, { method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}) })
const privateSkill = { id, company_id: 'company-a', team_id: null, atom_id: null, name: 'Own', description: 'D', body: 'Review first.', share_status: 'private', created_by: 'user', updated_at: '', reviewed_at: null, published_atom_id: null } as const

beforeEach(() => {
  vi.clearAllMocks(); reset(); eventBus.clear()
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user' }, supabase, error: null } as never)
  vi.mocked(requireWritePermission).mockResolvedValue({ ok: true } as never)
  vi.mocked(loadSkillCatalog).mockResolvedValue([])
  vi.mocked(loadCatalogSkill).mockResolvedValue(null)
  vi.mocked(loadCompanySkillRows).mockResolvedValue([privateSkill])
  community.open = true
  later.tasks = []
})

describe('skills HTTP routes', () => {
  it.each([
    () => GET(request('GET'), staticParams),
    () => POST(request('POST'), staticParams),
    () => PATCH(request('PATCH'), params),
    () => DELETE(request('DELETE'), params),
  ])('requires authentication', async (call) => {
    vi.mocked(requireAuth).mockResolvedValue({ error: NextResponse.json({}, { status: 401 }) } as never)
    expect((await call()).status).toBe(401)
    expect(supabase.from).not.toHaveBeenCalled()
  })
  it('lists metadata, not private bodies, with no-store caching', async () => {
    vi.mocked(loadSkillCatalog).mockResolvedValue([{ slug: `own/${id}`, body: 'Private secret', name: 'Own' }] as never)
    const result = await GET(request('GET'), staticParams)
    expect(result.status).toBe(200)
    expect(result.headers.get('Cache-Control')).toContain('no-store')
    expect(JSON.stringify(await result.json())).not.toContain('Private secret')
    expect(loadSkillCatalog).toHaveBeenCalledWith(supabase, 'company-a', { creators: serviceClient })
  })
  it('lists who saved an own item, read through the service-role client', async () => {
    vi.mocked(loadSkillCatalog).mockResolvedValue([{ slug: `own/${id}`, body: 'B', name: 'Own', createdBy: { name: 'Anna Andersson', deleted: false } }] as never)
    const result = await GET(request('GET'), staticParams)
    expect(result.status).toBe(200)
    expect((await result.json()).data[0].createdBy).toEqual({ name: 'Anna Andersson', deleted: false })
    // The RLS client reads the rows; only the profiles read goes through the service role.
    expect(vi.mocked(loadSkillCatalog).mock.calls[0]?.[0]).toBe(supabase)
    expect(vi.mocked(loadSkillCatalog).mock.calls[0]?.[2]).toEqual({ creators: serviceClient })
  })
  it('returns 404 for a private slug outside the active catalog', async () => {
    expect((await GET(request('GET', undefined, '?slug=own/other'), staticParams)).status).toBe(404)
    expect(loadCatalogSkill).toHaveBeenCalledWith(supabase, 'company-a', 'own/other', true, { creators: serviceClient })
  })
  it('rejects unknown query parameters', async () => {
    expect((await GET(request('GET', undefined, '?company_id=other'), staticParams)).status).toBe(400)
  })
  it('rejects executable Markdown before writing', async () => {
    expect((await POST(request('POST', { kind: 'own', name: 'Name', description: 'Desc', body: '<script />' }), staticParams)).status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })
  it('creates private instructions under the resolved company and user', async () => {
    enqueue({ data: { id } })
    expect((await POST(request('POST', { kind: 'own', name: 'Name', description: 'Desc', body: 'Use mappings.' }), staticParams)).status).toBe(201)
    expect(findCall('company_skills', 'insert')?.[0]).toMatchObject({ company_id: 'company-a', team_id: null, created_by: 'user', kind: 'workflow' })
  })
  it('stores what an own item is when it is written by hand', async () => {
    enqueue({ data: { id } })
    expect((await POST(request('POST', { kind: 'own', item_kind: 'rules', name: 'Name', description: 'Desc', body: 'Vidarefakturering: med moms.' }), staticParams)).status).toBe(201)
    expect(findCall('company_skills', 'insert')?.[0]).toMatchObject({ kind: 'rules' })
  })
  it('rejects an unknown kind of item', async () => {
    expect((await POST(request('POST', { kind: 'own', item_kind: 'connection', name: 'Name', description: 'Desc', body: 'B' }), staticParams)).status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })
  it('does not add a withdrawn catalog skill', async () => {
    enqueue({ data: null })
    expect((await POST(request('POST', { kind: 'catalog', atom_id: 'community/withdrawn' }), staticParams)).status).toBe(404)
    expect(findCalls('agent_atom_registry', 'eq')).toContainEqual(['is_active', true])
  })
  it.each([
    ['a member', { role: 'member', all_companies: true }],
    ['an admin limited to chosen clients', { role: 'admin', all_companies: false }],
  ])('refuses firm-wide instructions from %s', async (_who, membership) => {
    enqueue({ data: { team_id: 'firm' } }); enqueue({ data: membership })
    expect((await POST(request('POST', { kind: 'own', scope: 'team', name: 'N', description: 'D', body: 'B' }), staticParams)).status).toBe(403)
    expect(findCall('company_skills', 'insert')).toBeUndefined()
  })
  it('saves firm-wide instructions from an admin who reaches every client', async () => {
    enqueue({ data: { team_id: 'firm' } }); enqueue({ data: { role: 'admin', all_companies: true } }); enqueue({ data: { id } })
    expect((await POST(request('POST', { kind: 'own', scope: 'team', name: 'N', description: 'D', body: 'B' }), staticParams)).status).toBe(201)
    expect(findCall('company_skills', 'insert')?.[0]).toMatchObject({ company_id: null, team_id: 'firm' })
  })
  it('refuses to share while community is not open', async () => {
    community.open = false
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'author', confirmed_no_customer_data: true }), params)).status).toBe(403)
    expect(findCall('company_skills', 'update')).toBeUndefined()
  })
  it('rejects missing sharing consent', async () => {
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'author' }), params)).status).toBe(400)
  })
  it('refuses to publish under a reserved handle such as @accounted', async () => {
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'accounted', confirmed_no_customer_data: true }), params)).status).toBe(400)
    expect(findCall('company_skills', 'update')).toBeUndefined()
  })
  it('submits only the scoped private row with consent evidence', async () => {
    enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'author', confirmed_no_customer_data: true }), params)).status).toBe(200)
    expect(findCall('company_skills', 'update')?.[0]).toMatchObject({ share_status: 'submitted', author_handle: 'author', share_confirmed_at: expect.any(String) })
    expect(findCalls('company_skills', 'eq')).toContainEqual(['company_id', 'company-a'])
    expect(findCalls('company_skills', 'eq')).toContainEqual(['share_status', 'private'])
  })
  it('tells Accounted\'s reviewers about a share once the response is sent, linking the canonical app whatever host it came through', async () => {
    enqueue({ data: { id } })
    const spoofed = new Request('https://evil.example/api/skills', { method: 'PATCH', body: JSON.stringify({ action: 'submit', author_handle: 'author', confirmed_no_customer_data: true, kind: 'rules' }), headers: { 'Content-Type': 'application/json' } })
    expect((await PATCH(spoofed, params)).status).toBe(200)
    expect(notifyReviewersOfSubmission).not.toHaveBeenCalled()
    await Promise.all(later.tasks.map((task) => task()))
    expect(notifyReviewersOfSubmission).toHaveBeenCalledWith({ service: true }, { title: 'Own', handle: 'author', kind: 'rules' }, 'https://app.accounted.se/skills/granskning')
  })
  it('does not tell reviewers about a share that was not saved', async () => {
    enqueue({ data: null })
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'author', confirmed_no_customer_data: true }), params)).status).toBe(409)
    expect(later.tasks).toHaveLength(0)
  })
  it('stores the kind the author gives a shared item, and keeps the saved kind when none is given', async () => {
    enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'author', confirmed_no_customer_data: true, kind: 'analysis' }), params)).status).toBe(200)
    expect(findCall('company_skills', 'update')?.[0]).toMatchObject({ kind: 'analysis' })
    reset(); enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'author', confirmed_no_customer_data: true }), params)).status).toBe(200)
    expect(findCall('company_skills', 'update')?.[0]).not.toHaveProperty('kind')
  })
  it.each([{ kind: 'connection' }, { area: 'moms' }, { industries: ['vertical/restaurang-cafe'] }])('rejects an unknown kind or field %j', async (extra) => {
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'author', confirmed_no_customer_data: true, ...extra }), params)).status).toBe(400)
    expect(findCall('company_skills', 'update')).toBeUndefined()
  })
  it('sends community counts and the caller\'s own vote on community items only', async () => {
    vi.mocked(loadSkillCatalog).mockResolvedValue([
      { slug: 'community/stang-dagskassan', tier: 'community', name: 'Stäng dagskassan', body: 'B', reviewedAt: '2026-09-18' },
      { slug: 'bookkeep', tier: 'workflow', name: 'Bokför', body: 'B' },
    ] as never)
    enqueue({ data: [{ atom_id: 'community/stang-dagskassan', kind: 'workflow', author: 'kafe-norr', author_shared: 4, author_verified: false, votes: 48, used_by: 12, industries: ['restaurang-cafe'] }] })
    enqueue({ data: [{ id: 'f1', atom_id: 'community/stang-dagskassan', vote: true }] })
    const data = (await (await GET(request('GET'), staticParams)).json()).data
    expect(data[0].community).toEqual({
      kind: 'workflow', author: 'kafe-norr', author_shared: 4, author_verified: false, votes: 48, voted: true,
      reviewed_at: '2026-09-18', used_by: 12, industries: ['restaurang-cafe'],
    })
    expect(data[1].community).toBeUndefined()
    expect(supabase.rpc).toHaveBeenCalledWith('community_item_stats')
    expect(findCalls('community_feedback', 'eq')).toEqual([['user_id', 'user']])
  })
  it('freezes submitted text', async () => {
    vi.mocked(loadCompanySkillRows).mockResolvedValue([{ ...privateSkill, share_status: 'submitted' }])
    expect((await PATCH(request('PATCH', { action: 'edit', name: 'N', description: 'D', body: 'Changed' }), params)).status).toBe(409)
  })
  it('freezes published text too', async () => {
    vi.mocked(loadCompanySkillRows).mockResolvedValue([{ ...privateSkill, share_status: 'published' }])
    expect((await PATCH(request('PATCH', { action: 'edit', name: 'N', description: 'D', body: 'Changed' }), params)).status).toBe(409)
    expect(findCall('company_skills', 'update')).toBeUndefined()
  })
  it('edits a private item in place, so its id (and every routine using it) stays', async () => {
    enqueue({ data: { id } })
    const response = await PATCH(request('PATCH', { action: 'edit', name: ' Påminn ', description: 'Efter 14 dagar', body: '# Påminn\n\n1. Hämta fakturorna\n' }), params)
    expect(response.status).toBe(200)
    expect((await response.json()).data).toEqual({ id })
    expect(findCall('company_skills', 'update')?.[0]).toEqual({ name: 'Påminn', description: 'Efter 14 dagar', body: '# Påminn\n\n1. Hämta fakturorna' })
    expect(findCalls('company_skills', 'eq')).toEqual(expect.arrayContaining([['id', id], ['company_id', 'company-a'], ['share_status', 'private']]))
  })
  it('edits a firm-wide item under its team', async () => {
    vi.mocked(loadCompanySkillRows).mockResolvedValue([{ ...privateSkill, company_id: null, team_id: 'team-1' } as never])
    enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'edit', name: 'N', description: 'D', body: 'Changed' }), params)).status).toBe(200)
    expect(findCalls('company_skills', 'eq')).toContainEqual(['team_id', 'team-1'])
    expect(findCalls('company_skills', 'eq')).not.toContainEqual(['company_id', 'company-a'])
  })
  it('lets a person edit an AI-saved draft before adding it', async () => {
    vi.mocked(loadCompanySkillRows).mockResolvedValue([{ ...privateSkill, draft: true }])
    enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'edit', name: 'N', description: 'D', body: 'Changed' }), params)).status).toBe(200)
    expect(findCall('company_skills', 'update')?.[0]).not.toHaveProperty('draft')
  })
  it.each([
    { name: 'N', description: 'D', body: '<script />' },
    { name: '', description: 'D', body: 'Changed' },
    { name: 'N', description: '', body: 'Changed' },
    { name: 'N', description: 'D', body: 'Changed', kind: 'rules' },
  ])('rejects an edit that would not be saved: %j', async (edit) => {
    expect((await PATCH(request('PATCH', { action: 'edit', ...edit }), params)).status).toBe(400)
    expect(findCall('company_skills', 'update')).toBeUndefined()
  })
  it('answers 409 when the row changed under the edit', async () => {
    enqueue({ data: null })
    expect((await PATCH(request('PATCH', { action: 'edit', name: 'N', description: 'D', body: 'Changed' }), params)).status).toBe(409)
  })
  it('blocks viewer edits', async () => {
    vi.mocked(requireWritePermission).mockResolvedValue({ ok: false, response: NextResponse.json({}, { status: 403 }) })
    expect((await PATCH(request('PATCH', { action: 'edit', name: 'N', description: 'D', body: 'Changed' }), params)).status).toBe(403)
    expect(findCall('company_skills', 'update')).toBeUndefined()
  })
  it('adds an AI-saved draft so agents can load it', async () => {
    vi.mocked(loadCompanySkillRows).mockResolvedValue([{ ...privateSkill, draft: true }])
    enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'add' }), params)).status).toBe(200)
    expect(findCall('company_skills', 'update')?.[0]).toEqual({ draft: false })
    expect(findCalls('company_skills', 'eq')).toContainEqual(['company_id', 'company-a'])
  })
  it('refuses to add a skill that is not a draft', async () => {
    expect((await PATCH(request('PATCH', { action: 'add' }), params)).status).toBe(409)
    expect(findCall('company_skills', 'update')).toBeUndefined()
  })
  it.each(['submitted', 'published'] as const)('withdraws a %s item back to private, where the author can edit, share or delete it', async (share_status) => {
    vi.mocked(loadCompanySkillRows).mockResolvedValue([{ ...privateSkill, share_status }])
    enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'withdraw' }), params)).status).toBe(200)
    expect(findCall('company_skills', 'update')?.[0]).toEqual({ share_status: 'private' })
    expect(findCalls('company_skills', 'eq')).toContainEqual(['share_status', share_status])
  })
  it('refuses to withdraw an item that is not shared', async () => {
    expect((await PATCH(request('PATCH', { action: 'withdraw' }), params)).status).toBe(409)
    expect(findCall('company_skills', 'update')).toBeUndefined()
  })
  it('asks for a withdrawal before a shared item is deleted', async () => {
    vi.mocked(loadCompanySkillRows).mockResolvedValue([{ ...privateSkill, share_status: 'submitted' }])
    const response = await DELETE(request('DELETE'), params)
    expect(response.status).toBe(409)
    expect((await response.json()).error.message).toBe('Dra tillbaka delningen först.')
    expect(findCall('company_skills', 'delete')).toBeUndefined()
  })
  it.each([PATCH, DELETE])('returns 404 for an out-of-tenant record', async (handler) => {
    vi.mocked(loadCompanySkillRows).mockResolvedValue([])
    expect((await handler(request('PATCH', { action: 'withdraw' }), params)).status).toBe(404)
  })
  it('removes a private installation with both scope and status filters', async () => {
    enqueue({ data: { id } })
    expect((await DELETE(request('DELETE'), params)).status).toBe(200)
    expect(findCalls('company_skills', 'eq')).toEqual(expect.arrayContaining([['id', id], ['company_id', 'company-a'], ['share_status', 'private']]))
  })
  it('takes the knowledge chosen for the deleted flow with it', async () => {
    enqueue({ data: { id } })
    enqueue({ data: null })
    expect((await DELETE(request('DELETE'), params)).status).toBe(200)
    expect(findCall('company_agent_knowledge', 'delete')).toBeDefined()
    expect(findCalls('company_agent_knowledge', 'eq')).toEqual(expect.arrayContaining([['agent_id', `own/${id}`], ['company_id', 'company-a']]))
  })
  it('still answers 200 when the knowledge clean-up fails, since the flow is gone', async () => {
    enqueue({ data: { id } })
    enqueue({ data: null, error: { message: 'boom' } })
    expect((await DELETE(request('DELETE'), params)).status).toBe(200)
  })
  it('blocks viewer writes', async () => {
    vi.mocked(requireWritePermission).mockResolvedValue({ ok: false, response: NextResponse.json({}, { status: 403 }) })
    expect((await POST(request('POST', {}), staticParams)).status).toBe(403)
  })
})

// The routes an own item's pages call do not read the Agenter page's switch
// (AGENTS_PAGE_COMPANY_IDS): with it off for the company they answer as
// above, with the agent picture (AGENT_PICTURE_COMPANY_IDS) on or off.
describe.each([
  ['on', 'company-a'],
  ['off', 'another-company'],
])('skills HTTP routes with the Agenter page switched off and the agent picture %s', (_name, picture) => {
  beforeEach(() => {
    vi.stubEnv('AGENTS_PAGE_COMPANY_IDS', 'another-company')
    vi.stubEnv('AGENT_PICTURE_COMPANY_IDS', picture)
  })
  afterEach(() => vi.unstubAllEnvs())

  it('lists the own items', async () => {
    vi.mocked(loadSkillCatalog).mockResolvedValue([{ slug: `own/${id}`, body: 'B', name: 'Own' }] as never)
    const result = await GET(request('GET'), staticParams)
    expect(result.status).toBe(200)
    expect((await result.json()).data).toEqual([{ slug: `own/${id}`, name: 'Own' }])
  })
  it('reads one own item\'s text', async () => {
    vi.mocked(loadCatalogSkill).mockResolvedValue({ slug: `own/${id}`, body: 'Review first.', name: 'Own' } as never)
    const result = await GET(request('GET', undefined, `?slug=own/${id}`), staticParams)
    expect(result.status).toBe(200)
    expect((await result.json()).data.body).toBe('Review first.')
  })
  it('creates an own item', async () => {
    enqueue({ data: { id } })
    expect((await POST(request('POST', { kind: 'own', item_kind: 'rules', name: 'Name', description: 'Desc', body: 'Use mappings.' }), staticParams)).status).toBe(201)
    expect(findCall('company_skills', 'insert')?.[0]).toMatchObject({ company_id: 'company-a', kind: 'rules' })
  })
  it('edits an own item', async () => {
    enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'edit', name: 'N', description: 'D', body: 'Changed' }), params)).status).toBe(200)
    expect(findCall('company_skills', 'update')?.[0]).toEqual({ name: 'N', description: 'D', body: 'Changed' })
  })
  it('shares an own item', async () => {
    enqueue({ data: { id } })
    expect((await PATCH(request('PATCH', { action: 'submit', author_handle: 'author', confirmed_no_customer_data: true }), params)).status).toBe(200)
    expect(findCall('company_skills', 'update')?.[0]).toMatchObject({ share_status: 'submitted' })
  })
  it('deletes an own item', async () => {
    enqueue({ data: { id } })
    enqueue({ data: null })
    expect((await DELETE(request('DELETE'), params)).status).toBe(200)
    expect(findCall('company_skills', 'delete')).toBeDefined()
  })
})
