/**
 * Unit tests for the staged kontoplan tools: gnubok_create_account and
 * gnubok_update_account, now generated from the operations accounts.create /
 * accounts.update (src/lib/operations/accounts.ts). Covers registration/
 * scope/risk-tier wiring, the BAS 2026 prefill (resolve-don't-guess), the
 * duplicate/inactive pre-flight gates, and dry-run staging behaviour. The
 * refusals now carry the structured codes every door shares, so the
 * assertions pin the code plus the Swedish sentence instead of the old
 * hand-written English strings. Commit-side coverage (the same run() through
 * commitPendingOperation) lives in
 * lib/pending-operations/__tests__/account-and-note-executors.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { tools } from '../server'
import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { OPERATION_RISK_TIERS } from '@/lib/pending-operations/risk-tiers'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'

const createAccount = tools.find((t) => t.name === 'gnubok_create_account')!
const updateAccount = tools.find((t) => t.name === 'gnubok_update_account')!

/**
 * A 4-digit number guaranteed absent from the BAS 2026 catalog, in classes
 * 4-7 so the fixture's account_type 'expense' passes the class/type
 * consistency guard.
 */
function findNonBasNumber(): string {
  for (let n = 4000; n <= 7999; n++) {
    const candidate = String(n)
    if (!getBASReference(candidate)) return candidate
  }
  throw new Error('BAS catalog unexpectedly covers every 4-digit expense number')
}
const NON_BAS_NUMBER = findNonBasNumber()

const noopSupabase = { from: vi.fn() } as never

beforeEach(() => {
  vi.clearAllMocks()
})

describe('kontoplan tools: registration', () => {
  it('both tools exist, stage, and declare strict schemas', () => {
    for (const tool of [createAccount, updateAccount]) {
      expect(tool).toBeDefined()
      expect((tool.inputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(false)
      const out = tool.outputSchema as { properties?: Record<string, unknown>; required?: string[] }
      expect(out?.properties?.staged).toBeDefined()
      expect(out?.required).toContain('staged')
      expect(tool.description).toMatch(/stag(e|es|ing)/i)
      expect(tool.annotations.readOnlyHint).toBe(false)
      expect(tool.annotations.destructiveHint).toBe(false)
    }
  })

  it('only requires account_number', () => {
    expect((createAccount.inputSchema as { required?: string[] }).required).toEqual(['account_number'])
    expect((updateAccount.inputSchema as { required?: string[] }).required).toEqual(['account_number'])
  })

  it('is mapped to bookkeeping:write scope and low risk tier', () => {
    expect(TOOL_SCOPE_MAP.gnubok_create_account).toBe('bookkeeping:write')
    expect(TOOL_SCOPE_MAP.gnubok_update_account).toBe('bookkeeping:write')
    expect(OPERATION_RISK_TIERS.create_account).toBe('low')
    expect(OPERATION_RISK_TIERS.update_account).toBe('low')
  })
})

describe('gnubok_create_account: validation gates', () => {
  it('rejects a non-4-digit account number before any DB call', async () => {
    await expect(
      createAccount.execute({ account_number: '193' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/4 siffror/) })
    await expect(
      createAccount.execute({ account_number: '19300' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/4 siffror/) })
  })

  it('rejects when the account already exists and is active', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { account_number: '5410', account_name: 'Förbrukningsinventarier', is_active: true } })
    await expect(
      createAccount.execute({ account_number: '5410' }, 'company-1', 'user-1', supabase as never),
    ).rejects.toMatchObject({ code: 'ACCOUNT_EXISTS', message: expect.stringMatching(/finns redan/) })
  })

  it('answers ACCOUNT_EXISTS_INACTIVE when the account exists but is inactive', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { account_number: '5410', account_name: 'Förbrukningsinventarier', is_active: false } })
    // The code's remediation names gnubok_update_account (is_active=true).
    await expect(
      createAccount.execute({ account_number: '5410' }, 'company-1', 'user-1', supabase as never),
    ).rejects.toMatchObject({ code: 'ACCOUNT_EXISTS_INACTIVE', message: expect.stringMatching(/inaktiverat/) })
  })

  it('rejects a non-BAS number without name/type/balance', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null }) // no existing row
    await expect(
      createAccount.execute({ account_number: NON_BAS_NUMBER }, 'company-1', 'user-1', supabase as never),
    ).rejects.toMatchObject({ code: 'ACCOUNT_DETAILS_REQUIRED', message: expect.stringMatching(/BAS 2026/) })
  })

  it('rejects a percent-style default_vat_rate (must be a fraction)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    await expect(
      createAccount.execute(
        { account_number: '5410', default_vat_rate: 25 },
        'company-1', 'user-1', supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/^Invalid arguments: default_vat_rate: /) })
  })

  it('rejects an account_type inconsistent with the BAS class digit', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null }) // no existing row
    await expect(
      createAccount.execute(
        { account_number: '2999', account_name: 'Fel', account_type: 'expense', normal_balance: 'debit' },
        'company-1', 'user-1', supabase as never,
      ),
    ).rejects.toMatchObject({
      code: 'ACCOUNT_TYPE_CLASS_CONFLICT',
      details: { reason: expect.stringMatching(/BAS class 2/) },
    })
  })

  it('exposes untaxed_reserves in the input schema enum (21xx round-trip)', () => {
    const props = (createAccount.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties
    expect(props.account_type.enum).toContain('untaxed_reserves')
  })
})

describe('gnubok_create_account: staging behaviour (dry_run)', () => {
  it('prefills name/type/balance/SRU from the BAS catalog', async () => {
    const ref = getBASReference('5410')!
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null }) // no existing row
    const result = (await createAccount.execute(
      { account_number: '5410', dry_run: true },
      'company-1', 'user-1', supabase as never,
    )) as { dry_run?: boolean; preview: Record<string, unknown> }

    expect(result.dry_run).toBe(true)
    expect(result.preview).toMatchObject({
      account_number: '5410',
      account_name: ref.account_name,
      account_type: ref.account_type,
      normal_balance: ref.normal_balance,
      plan_type: 'full_bas',
      source: 'bas_2026',
    })
  })

  it('explicit args win over the BAS prefill', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    const result = (await createAccount.execute(
      { account_number: '5410', account_name: 'Verktyg och maskiner', dry_run: true },
      'company-1', 'user-1', supabase as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.account_name).toBe('Verktyg och maskiner')
    expect(result.preview.source).toBe('bas_2026')
  })

  it('stages a fully-specified custom account as plan_type k1 / source custom', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    const result = (await createAccount.execute(
      {
        account_number: NON_BAS_NUMBER,
        account_name: 'Eget specialkonto',
        account_type: 'expense',
        normal_balance: 'debit',
        dry_run: true,
      },
      'company-1', 'user-1', supabase as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview).toMatchObject({
      account_number: NON_BAS_NUMBER,
      account_name: 'Eget specialkonto',
      account_type: 'expense',
      normal_balance: 'debit',
      plan_type: 'k1',
      source: 'custom',
    })
  })
})

describe('gnubok_create_account / gnubok_update_account: staged rows', () => {
  it('stages the reused create_account pending type with the input as params', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // not in the chart yet (preview)
    enqueue({ data: { id: 'op-1', operation_type: 'create_account', status: 'pending' } }) // staging insert
    await createAccount.execute({ account_number: '5410' }, 'company-1', 'user-1', supabase as never)
    const insert = findCall('pending_operations', 'insert')?.[0] as Record<string, unknown>
    expect(insert).toMatchObject({ operation_type: 'create_account', params: { account_number: '5410' } })
    expect(String(insert.title)).toContain('5410')
    expect(String(insert.title)).toContain(getBASReference('5410')!.account_name)
  })

  it('stages the reused update_account pending type', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { account_number: '5410', account_name: 'Förbrukningsinventarier', is_active: true } })
    enqueue({ data: { id: 'op-1', operation_type: 'update_account', status: 'pending' } })
    await updateAccount.execute({ account_number: '5410', is_active: false }, 'company-1', 'user-1', supabase as never)
    expect(findCall('pending_operations', 'insert')?.[0]).toMatchObject({
      operation_type: 'update_account',
      params: { account_number: '5410', is_active: false },
    })
  })
})

describe('list tools: PostgREST 1000-row cap (fetchAllRows paging)', () => {
  const listAccounts = tools.find((t) => t.name === 'gnubok_list_accounts')!
  const listCustomers = tools.find((t) => t.name === 'gnubok_list_customers')!
  const listSuppliers = tools.find((t) => t.name === 'gnubok_list_suppliers')!
  const listArticles = tools.find((t) => t.name === 'gnubok_list_articles')!

  function makeChartRow(n: number, sortOrder: number | null = n) {
    return {
      account_number: String(n),
      account_name: `Konto ${n}`,
      account_class: Math.floor(n / 1000),
      account_group: String(n).slice(0, 2),
      account_type: 'asset',
      normal_balance: 'debit',
      is_active: true,
      description: null,
      sort_order: sortOrder,
    }
  }

  it('gnubok_list_accounts returns all 1290 accounts across two pages, in account_number order', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    // Page 1: exactly PAGE_SIZE rows so fetchAllRows requests a second page.
    // The pages arrive in account_number order, as Postgres returns them.
    // 1510 and 2050 carry sort_order 0 like every seeded account; none of
    // these may move: sort_order is not the BAS sequence.
    const page1 = Array.from({ length: 1000 }, (_, i) =>
      makeChartRow(1000 + i, 1000 + i === 1510 ? 0 : 1000 + i),
    )
    const page2 = Array.from({ length: 290 }, (_, i) =>
      makeChartRow(2000 + i, 2000 + i === 2050 ? 0 : 2000 + i),
    )
    enqueue({ data: page1 })
    enqueue({ data: page2 })

    const result = (await listAccounts.execute({}, 'company-1', 'user-1', supabase as never)) as {
      accounts: { account_number: string }[]
      count: number
    }

    expect(result.count).toBe(1290)
    // Paging invariant: ordered on the UNIQUE account_number, two ranges.
    expect(findCalls('chart_of_accounts', 'order')).toEqual([
      ['account_number', { ascending: true }],
      ['account_number', { ascending: true }],
    ])
    expect(findCalls('chart_of_accounts', 'range')).toEqual([
      [0, 999],
      [1000, 1999],
    ])
    expect(result.accounts.map((a) => a.account_number)).toEqual(
      [...page1, ...page2].map((a) => a.account_number),
    )
    expect(result.accounts[510].account_number).toBe('1510')
    expect(result.accounts[1050].account_number).toBe('2050')
    // sort_order is no longer selected at all.
    for (const [columns] of findCalls('chart_of_accounts', 'select')) {
      expect(String(columns)).not.toContain('sort_order')
    }
  })

  it('gnubok_list_customers pages on id and re-sorts by name', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    // Names descend while ids ascend, so the output order proves the re-sort.
    const makeCustomer = (i: number) => ({
      id: `c${String(i).padStart(4, '0')}`,
      name: `Kund ${String(1002 - i).padStart(4, '0')}`,
    })
    enqueue({ data: Array.from({ length: 1000 }, (_, i) => makeCustomer(i)) })
    enqueue({ data: Array.from({ length: 2 }, (_, i) => makeCustomer(1000 + i)) })

    const result = (await listCustomers.execute({}, 'company-1', 'user-1', supabase as never)) as {
      customers: { id: string; name: string }[]
      count: number
    }

    expect(result.count).toBe(1002)
    expect(findCalls('customers', 'order')).toEqual([
      ['id', { ascending: true }],
      ['id', { ascending: true }],
    ])
    expect(findCalls('customers', 'range')).toEqual([
      [0, 999],
      [1000, 1999],
    ])
    expect(result.customers[0].name).toBe('Kund 0001')
    expect(result.customers[1001].name).toBe('Kund 1002')
  })

  it('gnubok_list_suppliers pages on id and re-sorts by name', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const makeSupplier = (i: number) => ({
      id: `s${String(i).padStart(4, '0')}`,
      name: `Leverantör ${String(1002 - i).padStart(4, '0')}`,
    })
    enqueue({ data: Array.from({ length: 1000 }, (_, i) => makeSupplier(i)) })
    enqueue({ data: Array.from({ length: 2 }, (_, i) => makeSupplier(1000 + i)) })

    const result = (await listSuppliers.execute({}, 'company-1', 'user-1', supabase as never)) as {
      suppliers: { id: string; name: string }[]
      count: number
    }

    expect(result.count).toBe(1002)
    expect(findCalls('suppliers', 'order')).toEqual([
      ['id', { ascending: true }],
      ['id', { ascending: true }],
    ])
    expect(findCalls('suppliers', 'range')).toEqual([
      [0, 999],
      [1000, 1999],
    ])
    expect(result.suppliers[0].name).toBe('Leverantör 0001')
  })

  it('gnubok_list_articles pages on id and re-sorts by name', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const makeArticle = (i: number) => ({
      id: `a${String(i).padStart(4, '0')}`,
      name: `Artikel ${String(1002 - i).padStart(4, '0')}`,
    })
    enqueue({ data: Array.from({ length: 1000 }, (_, i) => makeArticle(i)) })
    enqueue({ data: Array.from({ length: 2 }, (_, i) => makeArticle(1000 + i)) })

    const result = (await listArticles.execute({}, 'company-1', 'user-1', supabase as never)) as {
      articles: { id: string; name: string }[]
      count: number
    }

    expect(result.count).toBe(1002)
    expect(findCalls('articles', 'order')).toEqual([
      ['id', { ascending: true }],
      ['id', { ascending: true }],
    ])
    expect(findCalls('articles', 'range')).toEqual([
      [0, 999],
      [1000, 1999],
    ])
    expect(result.articles[0].name).toBe('Artikel 0001')
  })

  it('gnubok_list_articles tells the currency a price is in', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'a1', name: 'Licens', price_excl_vat: 100, currency: 'EUR' }] })

    await listArticles.execute({}, 'company-1', 'user-1', supabase as never)

    // Without it an agent reads 100 EUR as 100 kr and puts that on a line.
    const columns = String(findCalls('articles', 'select')[0][0]).split(', ')
    expect(columns).toEqual(expect.arrayContaining(['price_excl_vat', 'currency']))
  })

  it('gnubok_list_accounts returns a single short page unchanged', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    // 1910 is seeded (sort_order 0) and 1930 user-added: Postgres returns
    // them in account_number order and the tool must keep it.
    enqueue({ data: [makeChartRow(1910, 0), makeChartRow(1930)] })

    const result = (await listAccounts.execute(
      { account_class: 1 },
      'company-1', 'user-1', supabase as never,
    )) as { accounts: { account_number: string }[]; count: number }

    expect(result.count).toBe(2)
    // One page only: 2 < PAGE_SIZE stops the loop.
    expect(findCalls('chart_of_accounts', 'range')).toEqual([[0, 999]])
    // Filters still applied inside the paged query builder.
    expect(findCalls('chart_of_accounts', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', 'company-1'],
        ['is_active', true],
        ['account_class', 1],
      ]),
    )
    expect(findCalls('chart_of_accounts', 'order')).toEqual([['account_number', { ascending: true }]])
    expect(result.accounts.map((a) => a.account_number)).toEqual(['1910', '1930'])
  })
})

describe('gnubok_update_account', () => {
  it('rejects a non-4-digit account number before any DB call', async () => {
    await expect(
      updateAccount.execute({ account_number: 'abcd', account_name: 'X' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/siffror/) })
  })

  it('answers ACCOUNT_NOT_FOUND when the account does not exist', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    await expect(
      updateAccount.execute(
        { account_number: '5410', account_name: 'Nytt namn' },
        'company-1', 'user-1', supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND', message: expect.stringMatching(/hittades inte/) })
  })

  it('rejects a call with no fields to change, before any DB call', async () => {
    await expect(
      updateAccount.execute({ account_number: '5410' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOTHING_TO_UPDATE' })
  })

  it('stages a momsruta override (vat_box) on a 26xx account', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        account_number: '2617',
        account_name: 'Utgående moms tjänster utanför EU 25 %',
        description: null,
        default_vat_code: null,
        default_vat_rate: null,
        default_vat_treatment: null,
        vat_box: null,
        sru_code: null,
        is_active: true,
      },
    })
    const result = (await updateAccount.execute(
      { account_number: '2617', vat_box: '30', dry_run: true },
      'company-1', 'user-1', supabase as never,
    )) as { dry_run?: boolean; preview: { current: Record<string, unknown>; changes: Record<string, unknown> } }

    expect(result.dry_run).toBe(true)
    expect(result.preview.current.vat_box).toBeNull()
    expect(result.preview.changes).toEqual({ vat_box: '30' })
  })

  it('refuses vat_box outside the set and on accounts that are not 26xx', async () => {
    const current = (accountNumber: string) => ({
      data: {
        account_number: accountNumber,
        account_name: 'x',
        description: null,
        default_vat_code: null,
        default_vat_rate: null,
        default_vat_treatment: null,
        vat_box: null,
        sru_code: null,
        is_active: true,
      },
    })
    const bad = createQueuedMockSupabase()
    bad.enqueue(current('2617'))
    await expect(
      updateAccount.execute(
        { account_number: '2617', vat_box: '49' },
        'company-1', 'user-1', bad.supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/^Invalid arguments: vat_box: /) })

    const wrongAccount = createQueuedMockSupabase()
    wrongAccount.enqueue(current('4545'))
    await expect(
      updateAccount.execute(
        { account_number: '4545', vat_box: '60' },
        'company-1', 'user-1', wrongAccount.supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNT_VAT_BOX_NOT_VAT_ACCOUNT', message: expect.stringMatching(/26xx/) })
  })

  it('dry-run preview carries current values and the requested changes', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        account_number: '5410',
        account_name: 'Förbrukningsinventarier',
        description: null,
        default_vat_code: null,
        default_vat_rate: null,
        sru_code: '7321', // 5410's catalog value (lib/bookkeeping/bas-data)
        is_active: true,
      },
    })
    const result = (await updateAccount.execute(
      { account_number: '5410', account_name: 'Verktyg', is_active: false, dry_run: true },
      'company-1', 'user-1', supabase as never,
    )) as { dry_run?: boolean; preview: { current: Record<string, unknown>; changes: Record<string, unknown> } }

    expect(result.dry_run).toBe(true)
    expect(result.preview.current.account_name).toBe('Förbrukningsinventarier')
    expect(result.preview.changes).toEqual({ account_name: 'Verktyg', is_active: false })
  })

  it('preserves an existing booking rate when only treatment changes', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        account_number: '4056', account_name: 'EU-varor', default_vat_rate: 0.12,
        default_vat_treatment: null, is_active: true,
      },
    })
    const result = (await updateAccount.execute(
      { account_number: '4056', default_vat_treatment: 'reverse_charge_eu_goods', dry_run: true },
      'company-1', 'user-1', supabase as never,
    )) as { preview: { changes: Record<string, unknown> } }

    expect(result.preview.changes).toEqual({
      default_vat_treatment: 'reverse_charge_eu_goods',
    })
  })

  it('can clear a treatment to restore BAS fallback', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        account_number: '3041', account_name: 'Försäljning', default_vat_rate: 0.25,
        default_vat_treatment: 'standard_25', is_active: true,
      },
    })
    const result = (await updateAccount.execute(
      { account_number: '3041', default_vat_treatment: null, dry_run: true },
      'company-1', 'user-1', supabase as never,
    )) as { preview: { changes: Record<string, unknown> } }

    expect(result.preview.changes).toEqual({ default_vat_treatment: null })
  })

  // Agent feedback seq 1088767: the REVENUE_ACCOUNT_WITHOUT_RUTA hint says to
  // set default_vat_rate 0 on a non-sales class 3 account, and the client sent
  // the untyped enum value as the string "0", refused as VALIDATION_ERROR.
  it('publishes default_vat_rate as a typed enum', () => {
    const properties = updateAccount.inputSchema.properties as Record<string, Record<string, unknown>>
    expect(properties.default_vat_rate).toEqual({ type: ['number', 'null'], enum: [0, 0.06, 0.12, 0.25, null] })
  })

  it.each([0, '0', '0.0'])('stages default_vat_rate 0 sent as %j', async (rate) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        account_number: '3990', account_name: 'Övriga ersättningar och intäkter', default_vat_rate: null,
        default_vat_treatment: null, is_active: true,
      },
    })
    const result = (await updateAccount.execute(
      { account_number: '3990', default_vat_rate: rate, dry_run: true },
      'company-1', 'user-1', supabase as never,
    )) as { preview: { changes: Record<string, unknown> } }

    expect(result.preview.changes).toEqual({ default_vat_rate: 0 })
  })

  it('reads "0.25" and "null" back as the rate and the clearing null', async () => {
    const current = {
      data: {
        account_number: '3041', account_name: 'Försäljning', default_vat_rate: 0.12,
        default_vat_treatment: null, is_active: true,
      },
    }
    const set = createQueuedMockSupabase()
    set.enqueue(current)
    const setResult = (await updateAccount.execute(
      { account_number: '3041', default_vat_rate: '0.25', dry_run: true },
      'company-1', 'user-1', set.supabase as never,
    )) as { preview: { changes: Record<string, unknown> } }
    expect(setResult.preview.changes).toEqual({ default_vat_rate: 0.25 })

    const clear = createQueuedMockSupabase()
    clear.enqueue(current)
    const clearResult = (await updateAccount.execute(
      { account_number: '3041', default_vat_rate: 'null', dry_run: true },
      'company-1', 'user-1', clear.supabase as never,
    )) as { preview: { changes: Record<string, unknown> } }
    expect(clearResult.preview.changes).toEqual({ default_vat_rate: null })
  })

  it('still refuses a rate outside the set, as a number or a string', async () => {
    for (const rate of [25, '25', 'zero']) {
      await expect(
        updateAccount.execute({ account_number: '3990', default_vat_rate: rate }, 'company-1', 'user-1', noopSupabase),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/^Invalid arguments: default_vat_rate: /) })
    }
  })
})

describe('gnubok_list_accounts: compact detail and paging', () => {
  // An agent evaluation brief 2026-09-16, F6: 379 accounts came back as 88 kB
  // in one answer. Both options are opt-in so every existing caller keeps the
  // rows it had; `total` rides along on every answer.
  const listAccounts = tools.find((t) => t.name === 'gnubok_list_accounts')!
  const full = (n: string, name: string, cls: number, vat: string | null) => ({
    account_number: n, account_name: name, account_class: cls, account_group: n.slice(0, 2), account_type: 'asset',
    normal_balance: 'debit', is_active: true, description: null, default_vat_treatment: vat,
  })
  const rows = [
    full('1930', 'Företagskonto', 1, null),
    full('2617', 'Utgående moms tjänster utanför EU 25 %', 2, null),
    full('4545', 'Import av varor 25 %', 4, 'import_goods'),
  ]
  const compactRows = rows.map(({ account_number, account_name, account_class, is_active, default_vat_treatment }) =>
    ({ account_number, account_name, account_class, is_active, default_vat_treatment }))
  const SELECT = 'account_number, account_name, account_class, account_group, account_type, normal_balance, is_active, description, default_vat_treatment'
  type Page = { accounts: { account_number: string }[]; count: number; total: number }

  it('compact selects only what an agent needs to pick or check a konto, and reports total', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: rows })
    const result = (await listAccounts.execute({ detail: 'compact' }, 'company-1', 'user-1', supabase as never)) as Page
    // One literal select for both modes: compact is a projection, so the
    // phantom-column scanner can still read every column name.
    expect(findCall('chart_of_accounts', 'select')).toEqual([SELECT])
    expect(result).toEqual({ accounts: compactRows, count: 3, total: 3 })
  })

  it('full detail keeps the previous columns, gains default_vat_treatment, and adds total', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: rows })
    const result = (await listAccounts.execute({}, 'company-1', 'user-1', supabase as never)) as Page
    expect(findCall('chart_of_accounts', 'select')).toEqual([SELECT])
    expect(result).toEqual({ accounts: rows, count: 3, total: 3 })
  })

  it('limit and offset page the result in account_number order and keep total', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: rows })
    const result = (await listAccounts.execute({ limit: 1, offset: 1 }, 'company-1', 'user-1', supabase as never)) as Page
    expect(result.accounts.map((a) => a.account_number)).toEqual(['2617'])
    expect(result.count).toBe(1)
    expect(result.total).toBe(3)
  })

  it('an offset past the end is an empty page with the total intact', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: rows })
    const result = (await listAccounts.execute({ limit: 50, offset: 10 }, 'company-1', 'user-1', supabase as never)) as Page
    expect(result).toEqual({ accounts: [], count: 0, total: 3 })
  })

  it('rejects a non-positive limit and a negative offset before any query', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    await expect(
      listAccounts.execute({ limit: 0 }, 'company-1', 'user-1', supabase as never),
    ).rejects.toThrow(/limit must be a positive integer/)
    await expect(
      listAccounts.execute({ offset: -1 }, 'company-1', 'user-1', supabase as never),
    ).rejects.toThrow(/offset must be a non-negative integer/)
    expect(calls).toHaveLength(0)
  })

  // 2026-10 session autopsy: search (27 calls) and query (24, now an alias)
  // were refused, with no parameter to map them to.
  const search = async (args: Record<string, unknown>) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: rows })
    return (await listAccounts.execute(args, 'company-1', 'user-1', supabase as never)) as Page
  }

  it('search matches the start of an account number', async () => {
    expect((await search({ search: '19' })).accounts.map((a) => a.account_number)).toEqual(['1930'])
    expect((await search({ search: '4545' })).accounts.map((a) => a.account_number)).toEqual(['4545'])
  })

  it('search matches any part of the name, whatever its case, and totals the matches', async () => {
    expect(await search({ search: 'IMPORT', detail: 'compact' })).toEqual({ accounts: [compactRows[2]], count: 1, total: 1 })
    expect((await search({ search: 'företags' })).accounts.map((a) => a.account_number)).toEqual(['1930'])
  })

  it('reads a search sent as a number as the digits of an account number', async () => {
    expect((await search({ search: 2617 })).accounts.map((a) => a.account_number)).toEqual(['2617'])
  })

  it('refuses an empty search or one that is not text before any query', async () => {
    for (const value of ['  ', { text: 'bank' }, 19.5]) {
      const { supabase, calls } = createQueuedMockSupabase()
      await expect(
        listAccounts.execute({ search: value }, 'company-1', 'user-1', supabase as never),
        JSON.stringify(value),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(/^search must be text/) })
      expect(calls).toHaveLength(0)
    }
  })
})
