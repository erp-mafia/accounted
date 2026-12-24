import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261223161507_vat_registrations: a company's VAT
// registrations in other countries and the accounts that belong to each.
// Members read them, writers write them for the active company only; one live
// registration per country; an account belongs to one registration; purpose,
// account number and rate must fit together; an account in a registration takes
// the VAT code 'foreign_registration' when it joins, no Swedish one while it
// stays, and loses it when it leaves; that code sits on class 3 accounts only
// (validated in 20261223161523); and save_vat_registration writes the
// registration, new accounts and what each is for all or nothing.

interface Seed {
  companyId: string
  owner: string
  viewer: string
  otherCompanyId: string
  otherOwner: string
}

let seed: Seed

async function insertAccount(companyId: string, userId: string, accountNumber: string): Promise<void> {
  const accountClass = Number(accountNumber[0])
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class,
        account_group, account_type, normal_balance, plan_type, is_system_account)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'credit', 'full_bas', false)
     ON CONFLICT (company_id, account_number) DO NOTHING`,
    [
      userId, companyId, accountNumber, `Konto ${accountNumber}`, accountClass, accountNumber.slice(0, 2),
      accountClass === 3 ? 'revenue' : accountClass === 1 ? 'asset' : 'liability',
    ],
  )
}

const REGISTRATION_INSERT = `INSERT INTO public.vat_registrations
    (id, company_id, country, vat_number, currency, rates)
  VALUES ($1, $2, $3, $4, $5, $6)`

async function insertRegistration(
  companyId: string,
  country: string,
  overrides: { vatNumber?: string; currency?: string; rates?: Array<number | null> } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(REGISTRATION_INSERT, [
    id, companyId, country, overrides.vatNumber ?? `${country}123456789`, overrides.currency ?? 'EUR',
    overrides.rates ?? [21, 9],
  ])
  return id
}

const ACCOUNT_INSERT = `INSERT INTO public.vat_registration_accounts
    (company_id, vat_registration_id, account_number, purpose, rate, is_default)
  VALUES ($1, $2, $3, $4, $5, $6)`

async function mapAccount(
  registrationId: string,
  accountNumber: string,
  purpose: string,
  rate: number | null = null,
  isDefault = true,
  companyId = seed.companyId,
): Promise<void> {
  await insertAccount(companyId, seed.owner, accountNumber)
  await getPool().query(ACCOUNT_INSERT, [companyId, registrationId, accountNumber, purpose, rate, isDefault])
}

beforeAll(async () => {
  const { companyId, userId: owner } = await seedCompany()
  const { companyId: otherCompanyId, userId: otherOwner } = await seedCompany()
  const viewer = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
  await setActiveCompany(owner, companyId)
  await setActiveCompany(viewer, companyId)
  await setActiveCompany(otherOwner, otherCompanyId)
  seed = { companyId, owner, viewer, otherCompanyId, otherOwner }
})

describe('vat_registrations', () => {
  it('takes one live registration per country, and a new one once the old is archived', async () => {
    const first = await insertRegistration(seed.companyId, 'NL')
    await expect(insertRegistration(seed.companyId, 'NL')).rejects.toThrow(/vat_registrations_one_live_per_country/)
    await getPool().query('UPDATE public.vat_registrations SET archived_at = now() WHERE id = $1', [first])
    await expect(insertRegistration(seed.companyId, 'NL')).resolves.toBeDefined()
    // Another company's registration in the same country is its own.
    await expect(insertRegistration(seed.otherCompanyId, 'NL')).resolves.toBeDefined()
  })

  it.each([
    ['Sweden, whose number is in company_settings', 'SE', {}, /country_check/],
    ['a country that is not a two-letter code', 'nl', {}, /country_check/],
    ['a number in lower case', 'DK', { vatNumber: 'dk12345678' }, /vat_number_check/],
    ['a number that ends in a space', 'DK', { vatNumber: 'DK12345678 ' }, /vat_number_check/],
    ['a currency that is not a code', 'DK', { currency: 'kr' }, /currency_check/],
    ['no rate at all', 'DK', { rates: [] }, /rates_check/],
    ['a rate of 0', 'DK', { rates: [25, 0] }, /rates_check/],
    ['a rate of 100', 'DK', { rates: [100] }, /rates_check/],
    ['an empty rate', 'DK', { rates: [25, null] }, /rates_check/],
  ])('refuses %s', async (_name, country, overrides, message) => {
    await expect(insertRegistration(seed.companyId, country, overrides)).rejects.toThrow(message)
  })

  it('keeps the separators a country outside the EU prints', async () => {
    await expect(
      insertRegistration(seed.companyId, 'CH', { vatNumber: 'CHE-123.456.789 MWST', currency: 'CHF', rates: [8.1, 2.6] }),
    ).resolves.toBeDefined()
  })
})

describe('vat_registration_accounts', () => {
  let registration: string
  beforeAll(async () => {
    registration = await insertRegistration(seed.companyId, 'FR', { rates: [20, 10, 5.5] })
  })

  it('takes an account per purpose and rate, and one account for every rate', async () => {
    await mapAccount(registration, '3061', 'sales_local', 20)
    await mapAccount(registration, '3062', 'sales_local', 5.5)
    await mapAccount(registration, '3063', 'sales_eu')
    await mapAccount(registration, '2681', 'output_vat')
    await mapAccount(registration, '2682', 'output_vat_self', 20)
    await mapAccount(registration, '2683', 'input_vat')
    await mapAccount(registration, '1655', 'settlement')
  })

  it('has one default per purpose and rate; further accounts are not defaults', async () => {
    await expect(mapAccount(registration, '3064', 'sales_local', 20)).rejects.toThrow(/one_default/)
    await expect(mapAccount(registration, '3065', 'sales_eu')).rejects.toThrow(/one_default/)
    await expect(mapAccount(registration, '3064', 'sales_local', 20, false)).resolves.toBeUndefined()
  })

  it('gives an account to one registration only', async () => {
    const other = await insertRegistration(seed.companyId, 'BE', { rates: [21] })
    await expect(mapAccount(other, '3061', 'sales_local', 21)).rejects.toThrow(/account_key/)
  })

  it.each([
    ['a local sale without its rate', '3070', 'sales_local', null, /rate_check/],
    ['a rate on a sale without VAT', '3070', 'sales_eu', 20, /rate_check/],
    ['a rate on input VAT', '2690', 'input_vat', 20, /rate_check/],
    ['a sale on a VAT account', '2690', 'sales_eu', null, /class_check/],
    ['VAT on a sales account', '3070', 'output_vat', null, /class_check/],
    ['the Swedish settlement account', '2650', 'settlement', null, /class_check/],
    ['the Swedish settlement account as VAT', '2650', 'output_vat', null, /class_check/],
    // A move from 2641 to either is read as a momsredovisning, and out of ruta 48.
    ['the Swedish VAT receivable', '1650', 'settlement', null, /class_check/],
    ['skattekontot', '1630', 'settlement', null, /class_check/],
    ['the VAT account of the OSS return', '2670', 'output_vat', null, /class_check/],
    ['the VAT account of the OSS return as settlement', '2670', 'settlement', null, /class_check/],
    ['a VAT account the Swedish declaration reads', '2612', 'output_vat', null, /class_check/],
    ['an input VAT account the Swedish declaration reads', '2646', 'input_vat', null, /class_check/],
    ['an unknown purpose', '2690', 'other_vat', null, /purpose_check/],
  ])('refuses %s', async (_name, account, purpose, rate, message) => {
    await expect(mapAccount(registration, account, purpose, rate, false)).rejects.toThrow(message)
  })

  it('never points at another company, nor at an account outside the kontoplan', async () => {
    await insertAccount(seed.otherCompanyId, seed.otherOwner, '3075')
    await expect(
      getPool().query(ACCOUNT_INSERT, [seed.otherCompanyId, registration, '3075', 'sales_eu', null, false]),
    ).rejects.toThrow(/registration_fkey/)
    await expect(
      getPool().query(ACCOUNT_INSERT, [seed.companyId, registration, '3999', 'sales_eu', null, false]),
    ).rejects.toThrow(/account_fkey/)
  })
})

describe('an account in a registration and the Swedish declaration', () => {
  let registration: string
  beforeAll(async () => {
    registration = await insertRegistration(seed.companyId, 'PL', { currency: 'PLN', rates: [23] })
  })

  const vatFields = async (accountNumber: string) => {
    const { rows } = await getPool().query<{ default_vat_treatment: string | null; default_vat_rate: string | null }>(
      `SELECT default_vat_treatment, default_vat_rate FROM public.chart_of_accounts
       WHERE company_id = $1 AND account_number = $2`,
      [seed.companyId, accountNumber],
    )
    return rows[0]
  }
  const setAccount = (accountNumber: string, assignment: string) =>
    getPool().query(
      `UPDATE public.chart_of_accounts SET ${assignment} WHERE company_id = $1 AND account_number = $2`,
      [seed.companyId, accountNumber],
    )

  it('gives a sales account its VAT code when it joins, and a VAT account none', async () => {
    await insertAccount(seed.companyId, seed.owner, '3171')
    await setAccount('3171', 'default_vat_rate = 0.25')
    await mapAccount(registration, '3171', 'sales_local', 23)
    expect(await vatFields('3171')).toEqual({ default_vat_treatment: 'foreign_registration', default_vat_rate: null })
    await mapAccount(registration, '2671', 'output_vat')
    expect(await vatFields('2671')).toEqual({ default_vat_treatment: null, default_vat_rate: null })
  })

  it.each([
    ['a Swedish VAT code', '3172', "default_vat_treatment = 'export_goods'", 'sales_export'],
    ['an OSS country', '3173', "default_vat_treatment = 'oss', oss_country = 'DE', oss_vat_rate = 19", 'sales_eu'],
    ['a momsruta', '2672', "vat_box = '10'", 'input_vat'],
  ])('refuses an account that already has %s', async (_name, accountNumber, assignment, purpose) => {
    await insertAccount(seed.companyId, seed.owner, accountNumber)
    await setAccount(accountNumber, assignment)
    await expect(mapAccount(registration, accountNumber, purpose)).rejects.toMatchObject({
      code: '23514',
      hint: 'account_has_vat_code',
    })
  })

  it.each([
    ['a Swedish VAT code', '3174', 'sales_eu', "default_vat_treatment = 'export_goods'"],
    ['no code, which would let its number decide', '3175', 'sales_export', 'default_vat_treatment = NULL'],
    ['a momsruta', '2673', 'input_vat', "vat_box = '48'"],
  ])('refuses it %s while it stays, and takes it again once it has left', async (_name, accountNumber, purpose, assignment) => {
    await mapAccount(registration, accountNumber, purpose)
    await expect(setAccount(accountNumber, assignment)).rejects.toMatchObject({
      code: '23514',
      hint: 'account_in_vat_registration',
    })
    // An ordinary edit goes through.
    await expect(setAccount(accountNumber, "account_name = 'Nytt namn'")).resolves.toMatchObject({ rowCount: 1 })
    await getPool().query('DELETE FROM public.vat_registration_accounts WHERE company_id = $1 AND account_number = $2', [
      seed.companyId, accountNumber,
    ])
    // Out of the registration, the code is gone: the declaration asks about the account again.
    expect(await vatFields(accountNumber)).toMatchObject({ default_vat_treatment: null })
    await expect(setAccount(accountNumber, assignment)).resolves.toMatchObject({ rowCount: 1 })
  })

  it('leaves its code behind when the row is pointed at another account', async () => {
    await mapAccount(registration, '3177', 'sales_reverse_charge')
    await insertAccount(seed.companyId, seed.owner, '3178')
    await getPool().query(
      `UPDATE public.vat_registration_accounts SET account_number = '3178' WHERE company_id = $1 AND account_number = '3177'`,
      [seed.companyId],
    )
    expect(await vatFields('3177')).toMatchObject({ default_vat_treatment: null })
    expect(await vatFields('3178')).toMatchObject({ default_vat_treatment: 'foreign_registration' })
    // Named but unchanged: nothing leaves.
    await getPool().query(
      `UPDATE public.vat_registration_accounts SET account_number = '3178' WHERE company_id = $1 AND account_number = '3178'`,
      [seed.companyId],
    )
    expect(await vatFields('3178')).toMatchObject({ default_vat_treatment: 'foreign_registration' })
  })

  it('stays in the kontoplan until it has left the registration', async () => {
    await mapAccount(registration, '2674', 'settlement')
    const remove = () =>
      getPool().query('DELETE FROM public.chart_of_accounts WHERE company_id = $1 AND account_number = $2', [
        seed.companyId, '2674',
      ])
    await expect(remove()).rejects.toThrow(/vat_registration_accounts_account_fkey/)
    await getPool().query('DELETE FROM public.vat_registration_accounts WHERE company_id = $1 AND account_number = $2', [
      seed.companyId, '2674',
    ])
    await expect(remove()).resolves.toMatchObject({ rowCount: 1 })
  })

  it('goes with its company when a sandbox is torn down', async () => {
    const { companyId, userId } = await seedCompany()
    await getPool().query(
      'INSERT INTO public.company_settings (user_id, company_id, is_sandbox) VALUES ($1, $2, true)',
      [userId, companyId],
    )
    const own = await insertRegistration(companyId, 'NL')
    await insertAccount(companyId, userId, '3171')
    await getPool().query(ACCOUNT_INSERT, [companyId, own, '3171', 'sales_local', 21, true])
    await runAsServiceRole((client) => client.query('SELECT public.cleanup_sandbox_user($1)', [userId]))
    const { rows } = await getPool().query('SELECT 1 FROM public.vat_registrations WHERE id = $1', [own])
    expect(rows).toEqual([])
  })
})

describe('a company archived by a migration reset', () => {
  it('keeps its registrations and their accounts as they were', async () => {
    const { companyId, userId } = await seedCompany()
    const own = await insertRegistration(companyId, 'NL')
    await insertAccount(companyId, userId, '3171')
    await insertAccount(companyId, userId, '3172')
    await getPool().query(ACCOUNT_INSERT, [companyId, own, '3171', 'sales_local', 21, true])
    const { companyId: replacement } = await seedCompany()
    await getPool().query(
      `INSERT INTO public.company_migration_resets (source_company_id, replacement_company_id, reason, confirmation_snapshot, source_counts)
       VALUES ($1, $2, 'owner confirmed archive and replace for the test', '{}', '{}')`,
      [companyId, replacement],
    )
    const refused = /Archived migration reset source records are immutable/
    await expect(insertRegistration(companyId, 'FR')).rejects.toThrow(refused)
    await expect(getPool().query(`UPDATE public.vat_registrations SET vat_number = 'NL2' WHERE id = $1`, [own])).rejects.toThrow(refused)
    await expect(getPool().query(ACCOUNT_INSERT, [companyId, own, '3172', 'sales_eu', null, true])).rejects.toThrow(refused)
    await expect(getPool().query('DELETE FROM public.vat_registration_accounts WHERE company_id = $1', [companyId])).rejects.toThrow(refused)
  })
})

describe('row security', () => {
  it('a member reads the company\'s registrations and nobody else\'s', async () => {
    const own = await insertRegistration(seed.companyId, 'DE', { rates: [19, 7] })
    const foreign = await insertRegistration(seed.otherCompanyId, 'DE', { rates: [19, 7] })
    const seen = await withUserContext(seed.viewer, async (client) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM public.vat_registrations')
      return rows.map((row) => row.id)
    })
    expect(seen).toContain(own)
    expect(seen).not.toContain(foreign)
  })

  it('a writer adds one for the active company, never for another', async () => {
    await expect(
      withUserContext(seed.owner, (client) =>
        client.query(REGISTRATION_INSERT, [randomUUID(), seed.companyId, 'FI', 'FI12345678', 'EUR', [25.5]]),
      ),
    ).resolves.toMatchObject({ rowCount: 1 })
    await expect(
      withUserContext(seed.owner, (client) =>
        client.query(REGISTRATION_INSERT, [randomUUID(), seed.otherCompanyId, 'FI', 'FI12345678', 'EUR', [25.5]]),
      ),
    ).rejects.toThrow()
  })

  it('a writer maps an account, which takes its code, and unmaps it', async () => {
    const own = await insertRegistration(seed.companyId, 'ES', { rates: [21] })
    await insertAccount(seed.companyId, seed.owner, '3176')
    await withUserContext(seed.owner, async (client) => {
      await client.query(ACCOUNT_INSERT, [seed.companyId, own, '3176', 'sales_eu', null, true])
      const { rows } = await client.query<{ default_vat_treatment: string }>(
        `SELECT default_vat_treatment FROM public.chart_of_accounts WHERE company_id = $1 AND account_number = '3176'`,
        [seed.companyId],
      )
      expect(rows[0]?.default_vat_treatment).toBe('foreign_registration')
      await expect(
        client.query(`DELETE FROM public.vat_registration_accounts WHERE company_id = $1 AND account_number = '3176'`, [
          seed.companyId,
        ]),
      ).resolves.toMatchObject({ rowCount: 1 })
    })
    await expect(
      withUserContext(seed.viewer, (client) =>
        client.query(ACCOUNT_INSERT, [seed.companyId, own, '3176', 'sales_eu', null, true]),
      ),
    ).rejects.toThrow()
  })

  it('a viewer writes nothing, and no session deletes a registration', async () => {
    await expect(
      withUserContext(seed.viewer, (client) =>
        client.query(REGISTRATION_INSERT, [randomUUID(), seed.companyId, 'FI', 'FI12345678', 'EUR', [25.5]]),
      ),
    ).rejects.toThrow()
    await expect(
      withUserContext(seed.owner, (client) =>
        client.query('DELETE FROM public.vat_registrations WHERE company_id = $1', [seed.companyId]),
      ),
    ).rejects.toThrow(/permission denied/)
  })
})

describe('save_vat_registration', () => {
  interface Placement {
    account_number: string
    purpose: string | null
    rate?: number | null
    is_default?: boolean
  }
  const SAVE = 'SELECT public.save_vat_registration($1, $2, $3, $4, $5, $6) AS id'
  const newAccount = (account_number: string, account_name = `Konto ${account_number}`) => ({
    account_number,
    account_name,
    account_type: account_number.startsWith('3') ? 'revenue' : 'liability',
    normal_balance: 'credit',
    sru_code: null,
  })
  const args = (
    company: { companyId: string; userId: string },
    id: string | null,
    registration: Record<string, unknown>,
    newAccounts: ReturnType<typeof newAccount>[] = [],
    accounts: Placement[] = [],
  ) => [company.companyId, company.userId, id, JSON.stringify(registration), JSON.stringify(newAccounts), JSON.stringify(accounts)]
  const save = async (...input: Parameters<typeof args>): Promise<string> => {
    const { rows } = await getPool().query<{ id: string }>(SAVE, args(...input))
    return rows[0]!.id
  }
  const placed = async (id: string) => {
    const { rows } = await getPool().query<{ account_number: string; purpose: string; rate: string | null; is_default: boolean }>(
      `SELECT account_number, purpose, rate, is_default FROM public.vat_registration_accounts
       WHERE vat_registration_id = $1 ORDER BY account_number`,
      [id],
    )
    return rows.map((row) => `${row.account_number} ${row.purpose} ${row.rate ?? '-'} ${row.is_default ? 'default' : 'extra'}`)
  }
  const NL = { country: 'NL', vat_number: 'NL123456789B01', currency: 'EUR', rates: [21, 9] }

  let company: { companyId: string; userId: string }
  beforeAll(async () => {
    company = await seedCompany()
    await setActiveCompany(company.userId, company.companyId)
  })

  it('writes a registration, its new accounts and what each is for', async () => {
    const id = await save(
      company, null, { ...NL, valid_from: '2026-01-01' },
      [newAccount('3110', 'Försäljning Nederländerna 21 %'), newAccount('2680')],
      [
        { account_number: '3110', purpose: 'sales_local', rate: 21, is_default: true },
        { account_number: '2680', purpose: 'output_vat', rate: null, is_default: true },
      ],
    )
    const { rows } = await getPool().query(
      `SELECT country, vat_number, currency, rates::text, valid_from::text, valid_to, archived_at
       FROM public.vat_registrations WHERE id = $1`,
      [id],
    )
    expect(rows).toEqual([
      {
        country: 'NL', vat_number: 'NL123456789B01', currency: 'EUR', rates: '{21.00,9.00}',
        valid_from: '2026-01-01', valid_to: null, archived_at: null,
      },
    ])
    expect(await placed(id)).toEqual(['2680 output_vat - default', '3110 sales_local 21.00 default'])
    const { rows: chart } = await getPool().query(
      `SELECT account_number, account_name, account_class, account_group, sort_order, default_vat_treatment
       FROM public.chart_of_accounts WHERE company_id = $1 AND account_number IN ('3110', '2680') ORDER BY 1`,
      [company.companyId],
    )
    expect(chart).toEqual([
      {
        account_number: '2680', account_name: 'Konto 2680', account_class: 2, account_group: '26', sort_order: 2680,
        default_vat_treatment: null,
      },
      {
        account_number: '3110', account_name: 'Försäljning Nederländerna 21 %', account_class: 3, account_group: '31',
        sort_order: 3110, default_vat_treatment: 'foreign_registration',
      },
    ])
  })

  it('writes nothing when one part is refused', async () => {
    await expect(
      save(
        company, null, { ...NL, country: 'FR', vat_number: 'FR12345678901', rates: [20] },
        [newAccount('3120'), newAccount('2684')],
        [
          { account_number: '3120', purpose: 'sales_local', rate: 20, is_default: true },
          // Already in the Dutch registration.
          { account_number: '2680', purpose: 'output_vat', rate: null, is_default: true },
        ],
      ),
    ).rejects.toMatchObject({ hint: 'account_in_vat_registration' })
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.vat_registrations WHERE company_id = $1 AND country = 'FR'
       UNION ALL SELECT 1 FROM public.chart_of_accounts WHERE company_id = $1 AND account_number IN ('3120', '2684')`,
      [company.companyId],
    )
    expect(rows).toEqual([])
  })

  it('changes only what it is given, moves a default and takes an account out', async () => {
    const id = await save(
      company, null, { country: 'DE', vat_number: 'DE123456789', currency: 'EUR', rates: [19] },
      [newAccount('3130'), newAccount('3131'), newAccount('3132')],
      [
        { account_number: '3130', purpose: 'sales_local', rate: 19, is_default: true },
        { account_number: '3131', purpose: 'sales_eu', rate: null, is_default: true },
      ],
    )
    await save(company, id, { rates: [19, 7] }, [], [
      { account_number: '3132', purpose: 'sales_local', rate: 19, is_default: true },
      { account_number: '3131', purpose: null },
    ])
    expect(await placed(id)).toEqual(['3130 sales_local 19.00 extra', '3132 sales_local 19.00 default'])
    const { rows } = await getPool().query(
      'SELECT vat_number, currency, rates::text, archived_at FROM public.vat_registrations WHERE id = $1',
      [id],
    )
    expect(rows).toEqual([{ vat_number: 'DE123456789', currency: 'EUR', rates: '{19.00,7.00}', archived_at: null }])
    const { rows: left } = await getPool().query(
      `SELECT default_vat_treatment FROM public.chart_of_accounts WHERE company_id = $1 AND account_number = '3131'`,
      [company.companyId],
    )
    expect(left).toEqual([{ default_vat_treatment: null }])

    // Two accounts swap places in one save.
    await save(company, id, {}, [], [
      { account_number: '3130', purpose: 'sales_local', rate: 19, is_default: true },
      { account_number: '3132', purpose: 'sales_local', rate: 19, is_default: false },
    ])
    expect(await placed(id)).toEqual(['3130 sales_local 19.00 default', '3132 sales_local 19.00 extra'])
  })

  it('archives and brings back', async () => {
    const id = await save(company, null, { country: 'BE', vat_number: 'BE0123456789', currency: 'EUR', rates: [21] })
    const archivedAt = async () =>
      (await getPool().query<{ archived_at: Date | null }>('SELECT archived_at FROM public.vat_registrations WHERE id = $1', [id]))
        .rows[0]!.archived_at
    await save(company, id, { archived: true })
    const first = await archivedAt()
    expect(first).toBeInstanceOf(Date)
    await save(company, id, { archived: true })
    expect(await archivedAt()).toEqual(first)
    await save(company, id, { archived: false })
    expect(await archivedAt()).toBeNull()
  })

  it("answers another company's registration as not found", async () => {
    const foreign = await insertRegistration(seed.otherCompanyId, 'LU', { rates: [17] })
    await expect(save(company, foreign, { vat_number: 'LU12345678' })).rejects.toMatchObject({
      hint: 'vat_registration_not_found',
    })
  })

  it('runs under row security: a writer saves for the active company, a viewer and another company do not', async () => {
    const own = { companyId: seed.companyId, userId: seed.owner }
    const input = args(own, null, { country: 'IT', vat_number: 'IT12345678901', currency: 'EUR', rates: [22] },
      [newAccount('3190')], [{ account_number: '3190', purpose: 'sales_local', rate: 22, is_default: true }])
    await withUserContext(seed.owner, async (client) => {
      await expect(client.query(SAVE, input)).resolves.toMatchObject({ rowCount: 1 })
    })
    await expect(withUserContext(seed.viewer, (client) => client.query(SAVE, input))).rejects.toThrow(/row-level security/)
    await expect(withUserContext(seed.otherOwner, (client) => client.query(SAVE, input))).rejects.toThrow(/row-level security/)
    await expect(
      withUserContext(seed.viewer, async (client) => {
        const { rows } = await client.query<{ id: string }>('SELECT id FROM public.vat_registrations LIMIT 1')
        return client.query(SAVE, args(own, rows[0]!.id, { vat_number: 'XX000000' }))
      }),
    ).rejects.toMatchObject({ hint: 'vat_registration_not_found' })
  })
})

describe("the VAT code 'foreign_registration'", () => {
  const setCode = (accountNumber: string) =>
    getPool().query(
      `UPDATE public.chart_of_accounts SET default_vat_treatment = 'foreign_registration'
       WHERE company_id = $1 AND account_number = $2`,
      [seed.companyId, accountNumber],
    )

  it('sits on a sales account and on nothing else', async () => {
    await insertAccount(seed.companyId, seed.owner, '3080')
    await insertAccount(seed.companyId, seed.owner, '2685')
    await expect(setCode('3080')).resolves.toMatchObject({ rowCount: 1 })
    await expect(setCode('2685')).rejects.toThrow(/default_vat_treatment_check/)
  })

  it('is held by a validated check', async () => {
    const { rows } = await getPool().query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
       WHERE conrelid = 'public.chart_of_accounts'::regclass
         AND conname = 'chart_of_accounts_default_vat_treatment_check'`,
    )
    expect(rows).toEqual([{ convalidated: true }])
  })
})
