/**
 * What an employee is paid takes payroll:read over MCP outside the payroll
 * tools too: a bank payment to them (lib/payments/orders/readable-payee.ts),
 * their employment agreement (lib/auth/readable-agreement.ts) and the
 * people in the company graph (lib/arkiv/graph/readable.ts). Asked through
 * the dispatcher, which hands a tool the key's scopes (KEY_SCOPE_TOOLS): a
 * tool left out of that list would answer every key as it answers a person.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createRowsMockSupabase, createTableMockSupabase, type TableMockResult } from '@/tests/helpers'

const COMPANY = '11111111-1111-4111-8111-111111111111'

const mocks = vi.hoisted(() => {
  // The agreement tools are registered where the rollout is set (operations/registry.ts).
  process.env.BOLAGET_COMPANY_IDS = '11111111-1111-4111-8111-111111111111'
  process.env.ARKIV_BRAIN_COMPANY_IDS = '11111111-1111-4111-8111-111111111111'
  return { scopes: [] as string[], serviceClient: null as unknown }
})

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn(() => mocks.serviceClient) }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/multi-user')>()),
  getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn(async () => ({
    userId: 'user-1',
    companyId: COMPANY,
    scopes: mocks.scopes,
    apiKeyId: 'key-1',
    apiKeyName: 'MCP-klient (OAuth)',
    client: 'claude',
    mode: 'live',
    unattendedCommitLimit: null,
    allowedCompanyIds: null,
  })),
  createServiceClientNoCookies: vi.fn(() => mocks.serviceClient),
}))

import { GRAPH_VERSION } from '@/lib/arkiv/graph/build'
import { ALL_SCOPES } from '@/lib/auth/api-keys'
import { PAYROLL_PROPOSAL_WITHHELD } from '@/lib/pending-operations/readable-proposal'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { registerPaymentInitiationProvider, resetPaymentInitiationProviders, type PaymentInitiationProvider } from '@/lib/payments/initiation/provider'
import { handleMcpRequest } from '../server'

/** Every scope but the one: payroll:write, and the reads of the books, give nothing of it. */
const WITHOUT = ALL_SCOPES.filter((scope) => scope !== 'payroll:read')
/** What the rows below say of Anna: who they are, their account and their pay. */
const HELD = /Anna|7890|43900/

const id = (kind: string, n: number) => `${kind}0000000-0000-4000-8000-00000000000${n}`
const [INVOICE_ORDER, FIRST_SALARY, SALARY, APPROVED_INVOICE, APPROVED_SALARY] = [1, 2, 3, 4, 5].map((n) => id('a', n))
const [RENT, EMPLOYMENT, EMPLOYMENT_READ] = [1, 2, 3].map((n) => id('b', n))

const order = (orderId: string, overrides: Record<string, unknown>) => ({
  id: orderId, company_id: COMPANY, purpose: 'supplier_invoice', supplier_invoice_id: null, supplier_invoice: null, salary_run_id: null, batch_id: null, status: 'draft',
  amount: 1000, currency: 'SEK', requested_execution_date: '2027-01-25', cash_account_id: id('c', 1),
  payee_type: 'bankgiro', payee_bankgiro: '50501055', payee_plusgiro: null, payee_clearing: null, payee_account: null, payee_iban: null, payee_name: 'Derome Bygg AB', payee_source: 'supplier', payee_check: 'new',
  reference_type: 'message', reference: 'Januari', end_to_end_id: orderId, provider_status: null, provider_error_code: null, outcome_unknown_at: null,
  approved_at: null, submitted_at: null, signed_at: null, executed_at: null, cancelled_at: null, matched_at: null, debtor_snapshot: null,
  created_at: '2027-01-02T09:00:00Z', updated_at: '2027-01-02T09:00:00Z',
  ...overrides,
})
const toAnna = { purpose: 'salary', salary_run_id: id('d', 1), amount: 31250, payee_type: 'bank_account', payee_bankgiro: null, payee_clearing: '8327', payee_account: '1234567890', payee_name: 'Anna Andersson', payee_source: 'employee', payee_check: 'unchecked' }

const agreement = (agreementId: string, overrides: Record<string, unknown>) => ({
  id: agreementId, company_id: COMPANY, kind: 'rental', origin: 'manual', title: 'Hyresavtal', status: 'active', counterparty_party_id: null, counterparty_name: 'Kvarnen AB',
  starts_on: '2026-01-01', ends_on: null, notice_months: 3, renewal_terms: null, amount: '12500.00', currency: 'SEK', period: 'monthly', first_due_on: '2026-01-31',
  principal: null, interest_rate: null, document_id: null, source_document_id: null, notes: null,
  ...overrides,
})
const annas = { kind: 'employment', title: 'Anställningsavtal', counterparty_name: 'Anna Andersson', amount: '43900.00' }
const payment = (n: number, agreement_id: string, amount: string) => ({
  id: id('e', n), company_id: COMPANY, agreement_id, kind: 'payment', due_on: '2027-01-25', amount, currency: 'SEK', direction: 'out', status: 'expected', amount_is_estimate: false, transaction_id: null,
})

const node = (ref: string, cluster: string, kind: string, label: string, meta = {}) => ({ ref, cluster, kind, label, weight: 1, meta })
const GRAPH = {
  company: { ref: `company:${COMPANY}`, name: 'Testbolaget AB' }, version: GRAPH_VERSION, computed_at: '2027-01-02T04:00:00Z', period: { from: '', to: '' }, months: [], series: {}, truncated: false,
  clusters: [{ id: 'person', label: 'Personer', count: 1 }],
  nodes: [
    node('account:7010', 'ledger', 'account', '7010 Löner'),
    node('person:anna', 'person', 'person', 'Anna Andersson'),
    node(`agreement:${RENT}`, 'agreement', 'agreement', 'Hyresavtal', { agreement_kind: 'rental' }),
    node(`agreement:${EMPLOYMENT}`, 'agreement', 'agreement', 'Anställningsavtal Anna', { agreement_kind: 'employment', amount: 43900 }),
  ],
  links: [
    { source: 'person:anna', target: 'account:7010', kind: 'role', evidence: { kind: 'derived', amount: 43900, payments: 1 } },
    { source: `agreement:${RENT}`, target: 'account:7010', kind: 'matched', evidence: { kind: 'match', amount: 12500, payments: 1 } },
  ],
}

const title = stagedTitle('k')`Godkänn betalning till obekräftat konto: ${'Anna Andersson'}`
const line = { payment_order_id: FIRST_SALARY, payee_name: 'Anna Andersson', payee_account: '8327-****7890', reason: 'first_salary', amount: 31250 }
const agreed = stagedTitle('k')`Registrera avtal: ${'Anställningsavtal Anna Andersson'}`
const proposal = (n: number, overrides: Record<string, unknown>) => ({
  id: id('f', n), company_id: COMPANY, user_id: 'user-1', operation_number: n, params: {}, status: 'pending', risk_level: 'high', actor_type: 'api_key', actor_id: 'key-2', actor_label: 'Claude',
  agent_reason: 'Annas första lön', rejection_category: null, rejection_reason: null, result_data: null, batch_id: null, trace_id: null, created_at: `2027-01-02T09:00:0${n}.000Z`, resolved_at: null,
  ...overrides,
})

type Answer = Record<string, unknown>

/** Rows one test adds, in place of the table's below. */
let more: Record<string, Answer[]> = {}

/** The names a select's columns answer under: 'id, kind:preview_data->>kind, lines(id)' is id, kind and lines. */
function columnsOf(select: string): string[] {
  let flat = select
  while (flat.includes('(')) flat = flat.replace(/\([^()]*\)/g, '')
  return flat.split(',').map((column) => column.trim().split(/[:!]/)[0]!)
}

/**
 * createRowsMockSupabase, answering only the columns that were asked for, as
 * the database does. What is held back is decided by columns that are not
 * answered (payee_source, a document, a kind): a read that leaves one out
 * would tell every key, and whole rows would hide it.
 */
function database(tables: Record<string, Answer[]>) {
  type Chain = Record<string, (...args: unknown[]) => Chain> & PromiseLike<TableMockResult>
  const rows = createRowsMockSupabase(tables).supabase
  const asked = (row: unknown, columns: string[]) =>
    row && !columns.includes('*') ? Object.fromEntries(Object.entries(row).filter(([column]) => columns.includes(column))) : row
  return createTableMockSupabase(
    Object.fromEntries(
      Object.keys(tables).map((table) => [
        table,
        async (calls: { method: string; args: unknown[] }[]) => {
          const { data, ...rest } = await calls.reduce((chain, { method, args }) => chain[method]!(...args), rows.from(table) as Chain)
          const columns = columnsOf(String(calls.findLast(({ method }) => method === 'select')?.args[0] ?? '*'))
          return { ...rest, data: Array.isArray(data) ? data.map((row) => asked(row, columns)) : asked(data, columns) }
        },
      ]),
    ),
  ).supabase
}

async function rpc(method: string, params: Record<string, unknown>, scopes: readonly string[]): Promise<Answer> {
  mocks.scopes = [...scopes]
  mocks.serviceClient = database({
    company_members: [
      { id: 'm-1', user_id: 'user-1', company_id: COMPANY, role: 'owner', companies: { id: COMPANY, name: 'Testbolaget AB', archived_at: null, company_settings: { company_name: 'Testbolaget AB' } } },
    ],
    companies: [{ id: COMPANY, name: 'Testbolaget AB', org_number: '5577000077' }],
    company_settings: [{ company_id: COMPANY, company_name: 'Testbolaget AB' }],
    payment_orders: [
      order(INVOICE_ORDER, {}), order(FIRST_SALARY, toAnna), order(SALARY, { ...toAnna, payee_check: 'known' }),
      order(APPROVED_INVOICE, { status: 'approved' }), order(APPROVED_SALARY, { ...toAnna, status: 'approved', payee_check: 'known' }),
    ],
    agreements: [agreement(RENT, {}), agreement(EMPLOYMENT, annas), agreement(EMPLOYMENT_READ, { ...annas, origin: 'derived', title: 'Anställningsavtal, läst', source_document_id: id('9', 1) })],
    agreement_obligations: [payment(1, RENT, '12500.00'), payment(2, EMPLOYMENT, '43900.00')],
    arkiv_graph_snapshots: [{ company_id: COMPANY, graph: GRAPH, computed_at: new Date().toISOString(), stale: false }],
    company_facts: [EMPLOYMENT, RENT].map((subject_id, n) => ({ id: id('8', n), company_id: COMPANY, subject_kind: 'agreement', subject_id, predicate: 'notice_period', value: 3, value_text: '3 månader', rank: 'normal', status: 'confirmed' })),
    pending_operations: [
      proposal(1, { operation_type: 'approve_payment_orders_new_payee', title: title.text, title_i18n: title.message, preview_data: { payment_orders: [line] }, payment_orders: [line], agreement_kind: null }),
      proposal(2, { operation_type: 'create_agreement', title: agreed.text, title_i18n: agreed.message, preview_data: { agreement_kind: 'employment', agreement: annas }, payment_orders: null, agreement_kind: 'employment' }),
    ],
    audit_log: [],
    payment_signing_links: [],
    ...more,
  })
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
  const { result, error } = await response.json()
  expect(error).toBeUndefined()
  return method === 'resources/read' ? JSON.parse(result.contents[0].text) : result
}

const call = (name: string, args: Answer, scopes: readonly string[]) => rpc('tools/call', { name, arguments: args }, scopes)

/** What a tool answers that did not refuse, and the same in the text a client without structured content reads. */
async function answer(name: string, args: Answer, scopes: readonly string[]): Promise<Answer> {
  const result = await call(name, args, scopes)
  expect(result.isError, JSON.stringify(result.content)).toBeUndefined()
  return result.structuredContent as Answer
}
/** All of what it answers a key without payroll:read, which says nothing of Anna. */
async function heldBack(name: string, args: Answer): Promise<Answer> {
  const result = await call(name, args, WITHOUT)
  expect(result.isError, JSON.stringify(result.content)).toBeUndefined()
  expect(JSON.stringify(result)).not.toMatch(HELD)
  return result.structuredContent as Answer
}
/** What a refusal says, all of it. */
async function refusal(name: string, args: Answer, scopes: readonly string[]): Promise<string> {
  const result = await call(name, args, scopes)
  expect(result.isError).toBe(true)
  return JSON.stringify(result)
}

const noBank = async (): Promise<never> => {
  throw new Error('a tool contacted the bank')
}

beforeEach(() => {
  vi.clearAllMocks()
  more = {}
  eventBus.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-01-04T10:00:00Z'))
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
  resetPaymentInitiationProviders()
  registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, createPayment: noBank, startSigning: noBank } as unknown as PaymentInitiationProvider)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  resetPaymentInitiationProviders()
})

describe('a bank payment to an employee over MCP', () => {
  it.each([
    ['gnubok_list_payment_orders', { status: 'all' }],
    ['gnubok_get_payment_order', { payment_order_id: SALARY }],
    ['gnubok_get_cash_forecast', { weeks: 13 }],
  ])('%s says who is paid only to a key with payroll:read', async (name, args) => {
    const held = JSON.stringify(await heldBack(name, args))
    expect(held).toContain('Anställd')
    expect(held).toContain('31250')
    expect(JSON.stringify(await answer(name, args, ALL_SCOPES))).toContain('Anna Andersson')
  })

  it.each([
    ['gnubok_approve_payment_orders', { payment_order_ids: [SALARY] }],
    ['gnubok_request_payment_approval', { payment_order_ids: [FIRST_SALARY] }],
  ])('%s stages it, and tells who is paid only to a key with payroll:read', async (name, args) => {
    for (const dry_run of [true, false]) {
      expect(await heldBack(name, { ...args, dry_run })).toMatchObject({ staged: !dry_run, preview: { total_amount: 31250 } })
      expect(JSON.stringify(await answer(name, { ...args, dry_run }, ALL_SCOPES))).toContain('Anna Andersson')
    }
    // Refused for a preview that is no longer the one they saw, it answers the new one: cut too.
    const stale = { ...args, dry_run: true, preview_token: `pv1.${'A'.repeat(43)}` }
    expect(await refusal(name, stale, WITHOUT)).not.toMatch(HELD)
    expect(await refusal(name, stale, ALL_SCOPES)).toContain('Anna Andersson')
  })

  it.each([
    ['gnubok_approve_payment_orders', 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED'],
    ['gnubok_request_payment_approval', 'PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL'],
  ])('%s refuses payments to two accounts without saying whose, to that key', async (name, code) => {
    const args = { payment_order_ids: [INVOICE_ORDER, FIRST_SALARY] }
    const held = await refusal(name, args, WITHOUT)
    expect(held).toContain(code)
    expect(held).not.toMatch(HELD)
    expect(await refusal(name, args, ALL_SCOPES)).toContain('Anna Andersson')
  })

  it('gnubok_request_payment_signature asks for no link to it: whoever gets the link reads who is paid, and the caller says who gets it', async () => {
    const args = { payment_order_ids: [APPROVED_INVOICE, APPROVED_SALARY], recipient_email: 'karin@example.se' }
    for (const dry_run of [true, false]) {
      const held = await refusal('gnubok_request_payment_signature', { ...args, dry_run }, WITHOUT)
      expect(held).toContain('INSUFFICIENT_SCOPE')
      expect(held).toContain(APPROVED_SALARY)
      expect(held).not.toMatch(HELD)
      expect(await answer('gnubok_request_payment_signature', { ...args, dry_run }, ALL_SCOPES)).toMatchObject({ staged: !dry_run, preview: { payees: ['Derome Bygg AB', 'Anna Andersson'] } })
      await heldBack('gnubok_request_payment_signature', { ...args, payment_order_ids: [APPROVED_INVOICE], dry_run })
    }
  })

  /** A payroll run and an account to pay it from, as gnubok_prepare_salary_payments reads them. */
  const payrollRun = (run: Answer = {}) => {
    const employee = { first_name: 'Anna', last_name: 'Andersson', clearing_number: '83279', bank_account_number: '1234567890' }
    const paid = { salary_run_id: id('d', 1), company_id: COMPANY, employee_id: id('9', 1), net_salary: 31250, tax_withheld: 12650, tax_withheld_override: null, employee }
    const approved = { id: id('d', 1), company_id: COMPANY, status: 'approved', period_year: 2027, period_month: 1, payment_date: '2027-01-25', payment_file_generated_at: null, corrects_run_id: null, ...run }
    more = {
      payment_orders: [],
      cash_accounts: [{ id: id('c', 1), company_id: COMPANY, iban: 'SE4550000000058398257466', currency: 'SEK', name: 'Företagskonto', enabled: true, bank_connection: { bank_name: 'SEB', affiliated_aspsp_id: null, psu_type: 'business' } }],
      salary_runs: [approved],
      salary_run_employees: [paid],
    }
    return { paid, approved, args: { salary_run_id: id('d', 1), cash_account_id: id('c', 1) } }
  }

  it('gnubok_prepare_salary_payments prepares them, and says whose pay to which account only to a key with payroll:read', async () => {
    const { args } = payrollRun()
    for (const dry_run of [true, false]) {
      const payees = [{ employee_id: null, name: 'Anställd', masked_account: '****', amount: 31250 }]
      expect(await heldBack('gnubok_prepare_salary_payments', { ...args, dry_run })).toMatchObject({ staged: !dry_run, preview: { payees, total: 31250, confirmation_required: null } })
      expect(JSON.stringify((await answer('gnubok_prepare_salary_payments', { ...args, dry_run }, ALL_SCOPES)).preview)).toMatch(/Anna Andersson.*31250/)
    }
    const stale = { ...args, dry_run: true, preview_token: `pv1.${'A'.repeat(43)}` }
    expect(await refusal('gnubok_prepare_salary_payments', stale, WITHOUT)).not.toMatch(HELD)
    expect(await refusal('gnubok_prepare_salary_payments', stale, ALL_SCOPES)).toContain('Anna Andersson')
  })

  it.each([
    ['paid too much by the run it corrects', 30000, 'executed'],
    ['whose earlier payment is at the bank', 31250, 'accepted'],
  ])('gnubok_prepare_salary_payments refuses a correction for somebody %s, and says whom only to a key with payroll:read', async (_of, net_salary, status) => {
    const { paid, approved, args } = payrollRun({ corrects_run_id: id('d', 2) })
    more.salary_runs!.push({ ...approved, id: id('d', 2), status: 'booked', corrects_run_id: null })
    more.salary_run_employees = [{ ...paid, net_salary }, { ...paid, salary_run_id: id('d', 2) }]
    more.payment_orders = [order(SALARY, { ...toAnna, salary_run_id: id('d', 2), employee_id: paid.employee_id, status })]
    for (const dry_run of [true, false]) {
      const held = await refusal('gnubok_prepare_salary_payments', { ...args, dry_run }, WITHOUT)
      expect(held).toContain('SALARY_RUN_BANK_PAYMENT_NOTHING_TO_PAY')
      expect(held).toContain('Anställd')
      expect(held).not.toMatch(HELD)
      expect(held).not.toContain(paid.employee_id)
      expect(await refusal('gnubok_prepare_salary_payments', { ...args, dry_run }, ALL_SCOPES)).toContain('Anna Andersson')
    }
  })
})

describe('an employment agreement over MCP', () => {
  it('is listed, with what it pays, only to a key with payroll:read', async () => {
    const ids = async (name: string, scopes: readonly string[]) => {
      const { agreements, obligations } = (await answer(name, {}, scopes)) as { agreements?: Answer[]; obligations?: Answer[] }
      return (agreements ?? obligations)!.map((row) => row.agreement_id)
    }
    expect(await ids('gnubok_list_agreements', WITHOUT)).toEqual([RENT])
    expect(await ids('gnubok_list_agreement_obligations', WITHOUT)).toEqual([RENT])
    expect((await ids('gnubok_list_agreements', ALL_SCOPES)).sort()).toEqual([RENT, EMPLOYMENT, EMPLOYMENT_READ])
    expect((await ids('gnubok_list_agreement_obligations', ALL_SCOPES)).sort()).toEqual([RENT, EMPLOYMENT])
  })

  it.each([
    ['gnubok_list_agreements', { kind: 'employment' }],
    ['gnubok_list_agreement_obligations', { agreement_id: EMPLOYMENT }],
    ['gnubok_update_agreement', { agreement_id: EMPLOYMENT, notice_months: 1, dry_run: true }],
    ['gnubok_end_agreement', { agreement_id: EMPLOYMENT, dry_run: true }],
    ['gnubok_get_record', { record_ref: `agreement:${EMPLOYMENT}` }],
    ['gnubok_get_record', { record_ref: `fact:${id('8', 0)}` }],
    ['gnubok_get_fact_history', { subject_ref: `agreement:${EMPLOYMENT}` }],
  ])('%s %j answers a key with payroll:read, and tells any other which scope it takes', async (name, args) => {
    const held = await refusal(name, args, WITHOUT)
    expect(held).toContain('INSUFFICIENT_SCOPE')
    expect(held).toContain('payroll:read')
    expect(held).not.toMatch(HELD)
    await answer(name, args, ALL_SCOPES)
  })

  it('a fact about it is found and proposed only with that key, and the proposal says which kind it is about', async () => {
    const amounts = [EMPLOYMENT, EMPLOYMENT_READ, RENT].map((subject_id, n) => ({
      id: id('8', n), company_id: COMPANY, subject_kind: 'agreement', subject_id, predicate: 'amount', value: n === 2 ? 12500 : 43900, value_text: n === 2 ? '12500 kr' : '43900 kr',
      rank: 'normal', status: 'confirmed', sys_to: null, source_document_id: null, sys_from: '2027-01-02T09:00:00Z',
    }))
    more.company_facts = amounts
    const found = async (scopes: readonly string[]) =>
      ((await answer('gnubok_search_records', { query: 'Belopp per period', kinds: ['fact'] }, scopes)).items as Answer[]).map((item) => item.record_ref)
    expect(await found(WITHOUT)).toEqual([1, 2].map((n) => `fact:${id('8', n)}`))
    expect(await found(ALL_SCOPES)).toHaveLength(3)

    const propose = (subject: string) => ({ subject_ref: `agreement:${subject}`, predicate: 'amount', value: 45000, rationale: 'Nytt avtal' })
    const held = await refusal('gnubok_propose_fact', propose(EMPLOYMENT), WITHOUT)
    expect(held).toContain('INSUFFICIENT_SCOPE')
    expect(held).not.toMatch(HELD)
    expect(await answer('gnubok_propose_fact', propose(EMPLOYMENT), ALL_SCOPES)).toMatchObject({ staged: true, preview: { prior_value: 43900, agreement_kind: 'employment' } })
    expect(await answer('gnubok_propose_fact', propose(RENT), WITHOUT)).toMatchObject({ staged: true, preview: { prior_value: 12500, agreement_kind: 'rental' } })
  })

  it('a start package names it only to that key, also one that a document says', async () => {
    const agreements = async (scopes: readonly string[]) =>
      (((await answer('gnubok_get_task', { kind: 'agent:year-end-close' }, scopes)).company_knowledge as Answer).agreements as Answer[]).map((row) => row.record_ref)
    expect(await agreements(WITHOUT)).toEqual([`agreement:${RENT}`])
    expect(await agreements(ALL_SCOPES)).toHaveLength(3)
  })

  it.each([
    ['gnubok_get_record', { record_ref: `agreement:${RENT}` }],
    ['gnubok_get_record', { record_ref: `agreement:${EMPLOYMENT_READ}` }],
    ['gnubok_get_fact_history', { subject_ref: `agreement:${RENT}` }],
    ['gnubok_update_agreement', { agreement_id: RENT, notice_months: 1, dry_run: true }],
    ['gnubok_end_agreement', { agreement_id: RENT, dry_run: true }],
  ])('%s %j answers every key: another agreement, or one a document in the archive says', async (name, args) => {
    await answer(name, args, WITHOUT)
  })
})

describe('the archive over MCP', () => {
  it('draws the people, with what they were paid, only for a key with payroll:read', async () => {
    const ask = { ref: 'account:7010', depth: 1 }
    expect(await heldBack('gnubok_get_neighbourhood', ask)).toMatchObject({ node_count: 2 })
    expect(JSON.stringify(await answer('gnubok_get_neighbourhood', ask, ALL_SCOPES))).toContain('Anna Andersson')

    const graph = (scopes: readonly string[]) => rpc('resources/read', { uri: 'Accounted://arkiv/graph' }, scopes)
    expect(JSON.stringify(await graph(WITHOUT))).not.toMatch(HELD)
    expect(await graph(ALL_SCOPES)).toMatchObject({ nodes: GRAPH.nodes, links: GRAPH.links })
  })

  it('the map names an employment agreement that no document says only to that key', async () => {
    const map = async (scopes: readonly string[]) =>
      ((await rpc('resources/read', { uri: 'Accounted://arkiv/map' }, scopes)).agreements as Answer[]).map((row) => row.record_ref)
    expect(await map(WITHOUT)).toEqual([RENT, EMPLOYMENT_READ].map((ref) => `agreement:${ref}`))
    expect(await map(ALL_SCOPES)).toHaveLength(3)
  })
})

describe('the proposals about them over MCP', () => {
  it('are listed without who is paid to a key without payroll:read', async () => {
    const list = async (scopes: readonly string[]) => (await answer('gnubok_list_pending_operations', {}, scopes)).operations as Answer[]
    const held = await list(WITHOUT)
    expect(JSON.stringify(held)).not.toMatch(HELD)
    expect(held.map(({ operation_type, title: told, preview_data, agent_reason }) => ({ operation_type, told, preview_data, agent_reason }))).toEqual(
      expect.arrayContaining([
        {
          operation_type: 'approve_payment_orders_new_payee',
          told: 'Godkänn betalning till obekräftat konto: …',
          preview_data: { payment_orders: [{ ...line, payee_name: 'Anställd', payee_account: '****' }] },
          agent_reason: null,
        },
        { operation_type: 'create_agreement', told: 'Registrera avtal: …', preview_data: { withheld: PAYROLL_PROPOSAL_WITHHELD }, agent_reason: null },
      ]),
    )
    expect(JSON.stringify(await list(ALL_SCOPES))).toContain('Anna Andersson')
  })

  it('hand out the link where a person approves one only to a key that may read who it pays', async () => {
    const supplier = { ...line, payment_order_id: INVOICE_ORDER, payee_name: 'Derome Bygg AB', payee_account: 'BG 5050-1055', reason: 'new_account' }
    const approval = (n: number, payment: Answer) =>
      proposal(n, { operation_type: 'approve_payment_orders_new_payee', title: 'Godkänn betalning', title_i18n: null, preview_data: { payment_orders: [payment] }, payment_orders: [payment], agreement_kind: null })
    const linked = async (scopes: readonly string[]) => {
      more.pending_operations = [approval(1, line), approval(2, supplier)]
      const { operations } = await answer('gnubok_list_pending_operations', {}, scopes)
      return (operations as Answer[]).filter((row) => row.bankid_approval).map((row) => row.id).sort()
    }
    expect(await linked(WITHOUT)).toEqual([id('f', 2)])
    expect(await linked(ALL_SCOPES)).toEqual([id('f', 1), id('f', 2)])
  })

  it('a request that somebody signs a payment to an employee is told as a payroll proposal, its link too', async () => {
    const payments = [{ payment_order_id: APPROVED_SALARY, payee_source: 'employee' }]
    const url = 'https://app.accounted.se/betala/the-token'
    const request = (n: number, preview: Answer) =>
      proposal(n, { operation_type: 'request_payment_signature', status: 'committed', title: 'Skicka betallänk', title_i18n: null, payment_orders: preview.payment_orders ?? null, agreement_kind: null, preview_data: { payees: ['Anna Andersson'], ...preview }, result_data: { url } })
    const list = async (scopes: readonly string[]) => {
      // The second was staged before a request said whose accounts it pays.
      more.pending_operations = [request(1, { payment_orders: payments }), request(2, {})]
      return (await answer('gnubok_list_pending_operations', { status: 'committed' }, scopes)).operations as Answer[]
    }
    const held = await list(WITHOUT)
    expect(held).toHaveLength(2)
    for (const row of held) expect(row).toMatchObject({ title: 'Förslag', preview_data: { withheld: PAYROLL_PROPOSAL_WITHHELD }, result_data: { withheld: PAYROLL_PROPOSAL_WITHHELD }, agent_reason: null })
    expect(JSON.stringify(held)).not.toMatch(/Anna|the-token/)
    for (const row of await list(ALL_SCOPES)) expect(row).toMatchObject({ preview_data: { payees: ['Anna Andersson'] }, result_data: { url } })
  })

  it('Accounted://attention names them by the fixed words of their titles', async () => {
    const samples = async (scopes: readonly string[]) => {
      const { categories } = (await rpc('resources/read', { uri: 'Accounted://attention' }, scopes)) as { categories: Array<{ key: string; samples: Answer[] }> }
      return categories.find((category) => category.key === 'pending_operations')!.samples
    }
    const held = await samples(WITHOUT)
    expect(held.map((row) => row.title)).toEqual(['Registrera avtal: …', 'Godkänn betalning till obekräftat konto: …'])
    for (const row of held) expect(Object.keys(row)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(payment_orders|agreement_kind)$/)]))
    expect((await samples(ALL_SCOPES)).map((row) => row.title)).toEqual([agreed.text, title.text])
    // One about a supplier's payment, or another agreement, is named whole.
    const rent = stagedTitle('k')`Registrera avtal: ${'Hyresavtal Vasagatan 12'}`
    const supplier = { ...line, payment_order_id: INVOICE_ORDER, payee_name: 'Derome Bygg AB', reason: 'new_account' }
    more.pending_operations = [
      proposal(1, { operation_type: 'approve_payment_orders_new_payee', title: title.text, title_i18n: title.message, payment_orders: [supplier], agreement_kind: null }),
      proposal(2, { operation_type: 'create_agreement', title: rent.text, title_i18n: rent.message, payment_orders: null, agreement_kind: 'rental' }),
    ]
    expect((await samples(WITHOUT)).map((row) => row.title)).toEqual([rent.text, title.text])
  })
})
