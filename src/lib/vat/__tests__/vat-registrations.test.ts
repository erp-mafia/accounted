/**
 * VAT registrations in other countries, the rules every door shares:
 * lib/vat/vat-registrations.ts. That the save is one transaction and that the
 * database holds the same rules is tests/pg/vat-registrations.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import {
  createVatRegistration,
  fetchRegisteredVatAccounts,
  listVatRegistrations,
  updateVatRegistration,
} from '../vat-registrations'

const log = createLogger('test')
const ctxFor = (supabase: unknown) => ({ supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log })

const NL_ID = '6f1d0000-0000-4000-8000-000000000001'
const FR_ID = '6f1d0000-0000-4000-8000-000000000002'

const chartRow = (account_number: string, over: Record<string, unknown> = {}) => ({
  account_number,
  account_name: `Konto ${account_number}`,
  account_class: Number(account_number[0]),
  is_active: true,
  default_vat_rate: null,
  default_vat_treatment: null,
  vat_box: null,
  oss_country: null,
  ...over,
})

const joined = (account_number: string, purpose: string, rate: number | null = null, is_default = true) => ({
  account_number,
  purpose,
  rate,
  is_default,
  account: { account_name: `Konto ${account_number}` },
})

/** Everything the Netherlands needs, on accounts already in the kontoplan. */
const NL_ACCOUNTS = [
  joined('3110', 'sales_local', 21),
  joined('3111', 'sales_local', 9),
  joined('3112', 'sales_reverse_charge'),
  joined('3113', 'sales_eu'),
  joined('3114', 'sales_export'),
  joined('2680', 'output_vat'),
  joined('2681', 'output_vat_self'),
  joined('2682', 'input_vat'),
  joined('2683', 'settlement'),
]
const NL_CHART = NL_ACCOUNTS.map((account) =>
  chartRow(account.account_number, account.purpose.startsWith('sales_') ? { default_vat_treatment: 'foreign_registration' } : {}),
)

const registrationRow = (over: Record<string, unknown> = {}) => ({
  id: NL_ID,
  country: 'NL',
  vat_number: 'NL123456789B01',
  currency: 'EUR',
  // numeric[] comes back as text over PostgREST.
  rates: ['21.00', '9.00'],
  valid_from: null,
  valid_to: null,
  archived_at: null,
  accounts: NL_ACCOUNTS,
  ...over,
})

/** The kontoplan and the registrations, as readBooks asks for them. */
function books(chart: unknown[], registrations: unknown[]) {
  const mock = createQueuedMockSupabase()
  mock.enqueue({ data: chart })
  mock.enqueue({ data: registrations })
  return mock
}

/** What went to save_vat_registration. */
const saved = (mock: ReturnType<typeof createQueuedMockSupabase>) =>
  (mock.supabase.rpc as ReturnType<typeof vi.fn>).mock.calls.map(([name, params]) => ({ name, params }))

interface Preview {
  new_accounts: unknown[]
  removed_accounts: unknown[]
  missing_accounts: unknown[]
  accounts: Array<Record<string, unknown>>
}
const previewOf = (outcome: unknown) => (outcome as { preview: Preview }).preview
const registrationsOf = (outcome: unknown) =>
  (outcome as { data: { registrations: Array<Record<string, unknown>> } }).data.registrations

beforeEach(() => {
  vi.clearAllMocks()
})

describe('listVatRegistrations', () => {
  it('answers each registration with its accounts in order and what is missing', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [registrationRow({ accounts: [...NL_ACCOUNTS].reverse().filter((row) => row.account_number !== '3111') })] })

    const outcome = await listVatRegistrations(ctxFor(mock.supabase))

    expect(outcome).toMatchObject({ ok: true })
    const [registration] = registrationsOf(outcome)
    expect(registration).toMatchObject({
      vat_registration_id: NL_ID,
      country: 'NL',
      rates: [21, 9],
      archived: false,
      missing_accounts: [{ purpose: 'sales_local', rate: 9 }],
    })
    expect((registration!.accounts as Array<{ account_number: string }>).map((row) => row.account_number)).toEqual([
      '3110', '3112', '3113', '3114', '2680', '2681', '2682', '2683',
    ])
    expect(mock.findCalls('vat_registrations', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('leaves the archived ones out unless asked, and puts them last', async () => {
    const rows = [
      registrationRow({ id: FR_ID, country: 'FR', archived_at: '2026-06-30T10:00:00Z' }),
      registrationRow(),
    ]
    const ids = async (filter?: { include_archived?: 'true' | 'false' }) => {
      const mock = createQueuedMockSupabase()
      mock.enqueue({ data: rows })
      return registrationsOf(await listVatRegistrations(ctxFor(mock.supabase), filter)).map((row) => row.vat_registration_id)
    }
    expect(await ids()).toEqual([NL_ID])
    expect(await ids({ include_archived: 'false' })).toEqual([NL_ID])
    expect(await ids({ include_archived: 'true' })).toEqual([NL_ID, FR_ID])
  })

  it('answers a failed read as an error, never as an empty list', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ error: { message: 'boom' } })
    expect(await listVatRegistrations(ctxFor(mock.supabase))).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
  })
})

describe('createVatRegistration', () => {
  const input = { country: 'nl', vat_number: 'NL 1234.56.789 B01', rates: [9, 21] }

  it('saves the number, the rates and a full set of new accounts in one call', async () => {
    const mock = books([chartRow('3110'), chartRow('2680')], [])
    mock.enqueue({ data: NL_ID }) // the save

    const outcome = await createVatRegistration(ctxFor(mock.supabase), input)

    // The answer is what was saved: a read after it could fail and call a done save an error.
    expect(outcome).toMatchObject({
      ok: true,
      created: true,
      data: { registration: { vat_registration_id: NL_ID, country: 'NL', vat_number: 'NL123456789B01', rates: [21, 9], archived: false, missing_accounts: [] } },
    })
    expect((outcome as { data: { registration: { accounts: Array<{ account_number: string }> } } }).data.registration.accounts.map((row) => row.account_number))
      .toEqual(['3120', '3121', '3122', '3123', '3124', '2681', '2682', '2683', '2684'])
    expect(mock.findCalls('vat_registrations', 'select')).toHaveLength(1)
    const [call] = saved(mock)
    expect(call!.name).toBe('save_vat_registration')
    expect(call!.params).toMatchObject({
      p_company_id: 'company-1',
      p_user_id: 'user-1',
      p_registration_id: null,
      p_registration: { country: 'NL', vat_number: 'NL123456789B01', currency: 'EUR', rates: [21, 9], valid_from: null, valid_to: null },
    })
    // 3110 and 2680 are taken: the sales take the next block of ten, the VAT the next numbers.
    expect(call!.params.p_new_accounts.map((row: { account_number: string }) => row.account_number)).toEqual([
      '3120', '3121', '3122', '3123', '3124', '2681', '2682', '2683', '2684',
    ])
    expect(call!.params.p_new_accounts[0]).toMatchObject({
      account_name: 'Försäljning Nederländerna 21 %',
      account_type: 'revenue',
      normal_balance: 'credit',
    })
    expect(call!.params.p_new_accounts.find((row: { account_name: string }) => row.account_name.startsWith('Ingående'))).toMatchObject({
      account_type: 'liability',
      normal_balance: 'debit',
    })
    expect(call!.params.p_accounts[0]).toEqual({ account_number: '3120', purpose: 'sales_local', rate: 21, is_default: true })
  })

  it('places the accounts named and adds only what they leave open', async () => {
    const mock = books([chartRow('3050'), chartRow('2690')], [])
    mock.enqueue({ data: NL_ID })

    await createVatRegistration(ctxFor(mock.supabase), {
      ...input,
      accounts: [
        { account_number: '3050', purpose: 'sales_local', rate: 21 },
        { account_number: '2690', purpose: 'output_vat' },
      ],
    })

    const { p_accounts, p_new_accounts } = saved(mock)[0]!.params
    expect(p_accounts.slice(0, 2)).toEqual([
      { account_number: '3050', purpose: 'sales_local', rate: 21, is_default: true },
      { account_number: '2690', purpose: 'output_vat', rate: null, is_default: true },
    ])
    const uses = p_accounts.map((row: { purpose: string; rate: number | null }) => `${row.purpose} ${row.rate ?? ''}`.trim())
    expect(uses).toHaveLength(new Set(uses).size)
    expect(p_new_accounts).toHaveLength(7)
  })

  it('a dry run answers the registration as it would be and writes nothing', async () => {
    const mock = books([], [])
    const outcome = await createVatRegistration(ctxFor(mock.supabase), input, { dryRun: true })
    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { vat_registration_id: null, country: 'NL', archived: false, missing_accounts: [] },
    })
    expect(previewOf(outcome).new_accounts).toHaveLength(9)
    expect(saved(mock)).toEqual([])
  })

  it('adds no account when told not to, and says what is missing', async () => {
    const mock = books([], [])
    const outcome = await createVatRegistration(ctxFor(mock.supabase), { ...input, create_accounts: false }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, preview: { new_accounts: [], accounts: [] } })
    expect(previewOf(outcome).missing_accounts).toHaveLength(9)
  })

  it.each([
    ['Sweden', { country: 'SE', vat_number: 'SE556677889901', rates: [25] }, 'country'],
    ['no country code', { country: 'Atlantis', vat_number: '123', rates: [20] }, 'country'],
    ['a number of another form', { ...input, vat_number: 'NL123' }, 'vat_number'],
    ['a rate of 0', { ...input, rates: [21, 0] }, 'rates'],
    ['a fraction for a percentage of three decimals', { ...input, rates: [5.555] }, 'rates'],
    ['no currency outside the EU', { country: 'NO', vat_number: '123456789 MVA', rates: [25] }, 'currency'],
    ['a currency without a rate', { ...input, currency: 'XXX' }, 'currency'],
    ['an end before the start', { ...input, valid_from: '2026-02-01', valid_to: '2026-01-31' }, 'valid_to'],
  ])('refuses %s before reading the books', async (_what, body, field) => {
    const mock = createQueuedMockSupabase()
    const outcome = await createVatRegistration(ctxFor(mock.supabase), body)
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field } })
    expect((outcome as { messageSv: string }).messageSv).toBeTruthy()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it.each([
    ['Monaco to France, whose VAT area it is in', { country: 'MC', vat_number: 'FR40303265045', rates: [20] }, 'MC räknas till Frankrike i momsen. Välj Frankrike.'],
    ['Northern Ireland back, with the reason', { country: 'XI', vat_number: 'XI123456789', rates: [20] }, 'Nordirland kan inte läggas upp än: där följer varor EU:s momsregler och tjänster Storbritanniens.'],
  ])('sends %s', async (_what, body, messageSv) => {
    const mock = createQueuedMockSupabase()
    const outcome = await createVatRegistration(ctxFor(mock.supabase), body)
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'country' }, messageSv })
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('takes a country outside the EU with its currency, and has no EU sales there', async () => {
    const mock = books([], [])
    const outcome = await createVatRegistration(
      ctxFor(mock.supabase),
      { country: 'NO', vat_number: '123456789 mva', currency: 'NOK', rates: [25] },
      { dryRun: true },
    )
    expect(outcome).toMatchObject({ ok: true, preview: { vat_number: '123456789 MVA', currency: 'NOK' } })
    expect(previewOf(outcome).accounts.map((row) => row.purpose)).not.toContain('sales_eu')
  })

  it('refuses a second live registration for the country, not one after an archived', async () => {
    const live = books([], [registrationRow()])
    expect(await createVatRegistration(ctxFor(live.supabase), input)).toMatchObject({
      ok: false,
      code: 'VAT_REGISTRATION_EXISTS',
      details: { country: 'NL', vat_registration_id: NL_ID },
      messageSv: 'Bolaget har redan en momsregistrering i Nederländerna: NL123456789B01.',
    })
    const ended = books([], [registrationRow({ archived_at: '2026-06-30T10:00:00Z', accounts: [] })])
    expect(await createVatRegistration(ctxFor(ended.supabase), input, { dryRun: true })).toMatchObject({ ok: true })
  })

  it('says so when no numbers are free', async () => {
    const every = Array.from({ length: 90 }, (_, i) => chartRow(String(3110 + i)))
    const mock = books(every, [])
    expect(await createVatRegistration(ctxFor(mock.supabase), input)).toMatchObject({
      ok: false,
      code: 'VAT_REGISTRATION_NO_FREE_ACCOUNTS',
    })
  })

  it('answers the guards of the database with their own codes', async () => {
    const cases = [
      [{ code: '23505', message: 'duplicate key value violates unique constraint "vat_registrations_one_live_per_country"' }, 'VAT_REGISTRATION_EXISTS'],
      [{ code: 'P0001', message: 'refused', hint: 'account_has_vat_code' }, 'ACCOUNT_HAS_VAT_CODE'],
      [{ code: 'P0001', message: 'refused', hint: 'account_in_vat_registration' }, 'ACCOUNT_IN_VAT_REGISTRATION'],
      [{ code: 'P0001', message: 'refused', hint: 'vat_registration_not_found' }, 'VAT_REGISTRATION_NOT_FOUND'],
      // Two saves planned the same free number.
      [{ code: '23505', message: 'duplicate key value violates unique constraint "chart_of_accounts_company_id_account_number_key"' }, 'CONFLICT'],
      [{ code: '08006', message: 'connection failure' }, 'UNKNOWN_ERROR'],
    ] as const
    for (const [error, code] of cases) {
      const mock = books([], [])
      mock.enqueue({ error })
      expect(await createVatRegistration(ctxFor(mock.supabase), input), code).toMatchObject({ ok: false, code })
    }
  })

  it('passes on the reason when another rule of the kontoplan refuses an account', async () => {
    // keep_contract_revenue_account_outside_vat, in its own words.
    const message = 'Konto 3112 tar upparbetade intäkter och står utanför momsdeklarationen: momskod och momsruta ska vara tomma och momssatsen 0'
    const mock = books([], [])
    mock.enqueue({ error: { code: '23514', message } })
    expect(await createVatRegistration(ctxFor(mock.supabase), input)).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      messageSv: message,
    })
  })

  it('gives the default to the later of two accounts for the same sale, in what it saves too', async () => {
    const mock = books([chartRow('3050'), chartRow('3051')], [])
    mock.enqueue({ data: NL_ID })

    await createVatRegistration(ctxFor(mock.supabase), {
      ...input,
      accounts: [
        { account_number: '3050', purpose: 'sales_local', rate: 21 },
        { account_number: '3051', purpose: 'sales_local', rate: 21, is_default: true },
      ],
    })

    expect(saved(mock)[0]!.params.p_accounts.slice(0, 2)).toEqual([
      { account_number: '3050', purpose: 'sales_local', rate: 21, is_default: false },
      { account_number: '3051', purpose: 'sales_local', rate: 21, is_default: true },
    ])
  })
})

describe('which accounts a registration may take', () => {
  const place = async (chart: unknown[], account: Record<string, unknown>, registrations: unknown[] = []) => {
    const mock = books(chart, registrations)
    return createVatRegistration(
      ctxFor(mock.supabase),
      { country: 'NL', vat_number: 'NL123456789B01', rates: [21], accounts: [account as never] },
      { dryRun: true },
    )
  }

  it.each([
    ['one that is not there', [], { account_number: '3110', purpose: 'sales_local', rate: 21 }, 'ACCOUNT_NOT_FOUND'],
    ['an inactive one', [chartRow('3110', { is_active: false })], { account_number: '3110', purpose: 'sales_local', rate: 21 }, 'ACCOUNT_NOT_FOUND'],
    ['one the Swedish return reads by its number', [chartRow('3001')], { account_number: '3001', purpose: 'sales_local', rate: 21 }, 'ACCOUNT_HAS_VAT_CODE'],
    ['one with a Swedish VAT code', [chartRow('3110', { default_vat_treatment: 'export_goods' })], { account_number: '3110', purpose: 'sales_export' }, 'ACCOUNT_HAS_VAT_CODE'],
    ['one with a ruta of its own', [chartRow('2690', { vat_box: '48' })], { account_number: '2690', purpose: 'input_vat' }, 'ACCOUNT_HAS_VAT_CODE'],
    ['an OSS account', [chartRow('2690', { oss_country: 'NL' })], { account_number: '2690', purpose: 'output_vat' }, 'ACCOUNT_HAS_VAT_CODE'],
    ['a Swedish VAT account', [chartRow('2641')], { account_number: '2641', purpose: 'input_vat' }, 'VALIDATION_ERROR'],
    ['a purchase account for sales', [chartRow('4010')], { account_number: '4010', purpose: 'sales_export' }, 'VALIDATION_ERROR'],
    ['sales with VAT and no rate', [chartRow('3110')], { account_number: '3110', purpose: 'sales_local' }, 'VALIDATION_ERROR'],
    ['a rate on sales without VAT', [chartRow('3110')], { account_number: '3110', purpose: 'sales_eu', rate: 21 }, 'VALIDATION_ERROR'],
    ['a rate the registration does not have', [chartRow('3110')], { account_number: '3110', purpose: 'sales_local', rate: 9 }, 'VALIDATION_ERROR'],
  ])('refuses %s', async (_what, chart, account, code) => {
    expect(await place(chart, account)).toMatchObject({ ok: false, code })
  })

  it('refuses one another registration has, by the name of its country', async () => {
    const french = registrationRow({ id: FR_ID, country: 'FR', vat_number: 'FR12345678901', accounts: [joined('3110', 'sales_eu')] })
    expect(
      await place([chartRow('3110', { default_vat_treatment: 'foreign_registration' })], { account_number: '3110', purpose: 'sales_eu' }, [french]),
    ).toMatchObject({
      ok: false,
      code: 'ACCOUNT_IN_VAT_REGISTRATION',
      messageSv: 'Konto 3110 hör redan till momsregistreringen i Frankrike.',
    })
  })

  it('refuses the same account twice', async () => {
    const mock = books([chartRow('3110')], [])
    const outcome = await createVatRegistration(
      ctxFor(mock.supabase),
      {
        country: 'NL',
        vat_number: 'NL123456789B01',
        rates: [21],
        accounts: [
          { account_number: '3110', purpose: 'sales_local', rate: 21 },
          { account_number: '3110', purpose: 'sales_eu' },
        ],
      },
      { dryRun: true },
    )
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { account_number: '3110' } })
  })
})

describe('updateVatRegistration', () => {
  it('writes only what was sent', async () => {
    const mock = books(NL_CHART, [registrationRow()])
    mock.enqueue({ data: NL_ID })

    const outcome = await updateVatRegistration(ctxFor(mock.supabase), NL_ID, { valid_to: '2026-12-31' })

    expect(outcome).toMatchObject({ ok: true, data: { registration: { valid_to: '2026-12-31' } } })
    expect(saved(mock)[0]!.params).toEqual({
      p_company_id: 'company-1',
      p_user_id: 'user-1',
      p_registration_id: NL_ID,
      p_registration: { valid_to: '2026-12-31' },
      p_new_accounts: [],
      p_accounts: [],
    })
  })

  it('a new rate gets its sales account only when accounts are asked for', async () => {
    const without = books(NL_CHART, [registrationRow({ rates: ['21.00'], accounts: NL_ACCOUNTS.filter((row) => row.rate !== 9) })])
    expect(await updateVatRegistration(ctxFor(without.supabase), NL_ID, { rates: [21, 9] }, { dryRun: true })).toMatchObject({
      ok: true,
      preview: { new_accounts: [], missing_accounts: [{ purpose: 'sales_local', rate: 9 }], changes: { rates: [21, 9] } },
    })
    // Beside the country's other sales accounts, not in the next country's block.
    const withAccounts = books(NL_CHART, [
      registrationRow({ rates: ['21.00'], accounts: NL_ACCOUNTS.filter((row) => row.rate !== 9) }),
    ])
    expect(
      await updateVatRegistration(ctxFor(withAccounts.supabase), NL_ID, { rates: [21, 9], create_accounts: true }, { dryRun: true }),
    ).toMatchObject({
      ok: true,
      preview: { new_accounts: [{ account_number: '3115', account_name: 'Försäljning Nederländerna 9 %' }], missing_accounts: [] },
    })
  })

  it('an account that takes over as default takes it from the other, and one leaves with purpose null', async () => {
    const mock = books([...NL_CHART, chartRow('3190')], [registrationRow()])
    const outcome = await updateVatRegistration(
      ctxFor(mock.supabase),
      NL_ID,
      {
        accounts: [
          { account_number: '3114', purpose: null },
          { account_number: '3190', purpose: 'sales_local', rate: 21, is_default: true },
        ],
      },
      { dryRun: true },
    )
    const { accounts, missing_accounts, removed_accounts } = previewOf(outcome)
    expect(accounts.filter((row) => row.purpose === 'sales_local' && row.rate === 21)).toEqual([
      expect.objectContaining({ account_number: '3190', is_default: true }),
      expect.objectContaining({ account_number: '3110', is_default: false }),
    ])
    expect(accounts.map((row) => row.account_number)).not.toContain('3114')
    // The approver reads what leaves, not only what is left.
    expect(removed_accounts).toEqual([{ account_number: '3114', account_name: 'Konto 3114' }])
    expect(missing_accounts).toEqual([{ purpose: 'sales_export', rate: null }])
  })

  it('refuses to take out an account that is not in it, and an unknown registration', async () => {
    const mock = books(NL_CHART, [registrationRow()])
    expect(
      await updateVatRegistration(ctxFor(mock.supabase), NL_ID, { accounts: [{ account_number: '3999', purpose: null }] }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { account_number: '3999' } })
    const other = books(NL_CHART, [registrationRow()])
    expect(await updateVatRegistration(ctxFor(other.supabase), FR_ID, { archived: true })).toMatchObject({
      ok: false,
      code: 'VAT_REGISTRATION_NOT_FOUND',
    })
  })

  it('checks the dates against what is stored, and a restore against the live registration', async () => {
    const dated = books(NL_CHART, [registrationRow({ valid_from: '2026-07-01' })])
    expect(await updateVatRegistration(ctxFor(dated.supabase), NL_ID, { valid_to: '2026-06-30' })).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'valid_to' },
    })
    const replaced = books(NL_CHART, [
      registrationRow(),
      registrationRow({ id: FR_ID, archived_at: '2026-01-31T10:00:00Z', accounts: [] }),
    ])
    expect(await updateVatRegistration(ctxFor(replaced.supabase), FR_ID, { archived: false })).toMatchObject({
      ok: false,
      code: 'VAT_REGISTRATION_EXISTS',
    })
  })
})

describe('fetchRegisteredVatAccounts', () => {
  it('is every account of every registration with its country, inside the company', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({
      data: [
        { account_number: '3110', registration: { country: 'NL' } },
        { account_number: '3120', registration: { country: 'FR' } },
      ],
    })
    expect(await fetchRegisteredVatAccounts(mock.supabase as never, 'company-1')).toEqual(
      new Map([['3110', 'NL'], ['3120', 'FR']]),
    )
    expect(mock.findCalls('vat_registration_accounts', 'eq')).toEqual([['company_id', 'company-1']])
  })
})
