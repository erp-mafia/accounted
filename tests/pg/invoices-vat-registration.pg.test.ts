import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261223194307_invoices_vat_registration (validated in
// 20261223194321): an invoice made under a VAT registration in another country
// names it, prints its number and has no momsruta, all three or none; the
// registration is the company's own and stays while an invoice names it; a
// row's VAT account is one a registration can have; and a corrected VAT number
// reaches the drafts, never an issued invoice.

interface Seed {
  companyId: string
  owner: string
  registration: string
  otherRegistration: string
}

let seed: Seed

async function insertRegistration(companyId: string, country = 'NL', vatNumber = 'NL123456789B13'): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.vat_registrations (id, company_id, country, vat_number, currency, rates)
     VALUES ($1, $2, $3, $4, 'EUR', '{21,9}')`,
    [id, companyId, country, vatNumber],
  )
  return id
}

interface Header {
  status?: string
  vat_treatment?: string | null
  vat_registration_id?: string | null
  seller_vat_number?: string | null
  moms_ruta?: string | null
}

const UNDER_REGISTRATION = (): Required<Omit<Header, 'status'>> => ({
  vat_treatment: 'foreign_registration',
  vat_registration_id: seed.registration,
  seller_vat_number: 'NL123456789B13',
  moms_ruta: null,
})

async function insertInvoice(header: Header, companyId = seed.companyId, userId = seed.owner): Promise<string> {
  const id = randomUUID()
  const status = header.status ?? 'draft'
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, invoice_number, invoice_date, due_date, status, currency, subtotal, vat_amount, total,
        vat_treatment, vat_registration_id, seller_vat_number, moms_ruta)
     VALUES ($1, $2, $3, $4, '2027-01-15', '2027-02-14', $5, 'EUR', 1000, 210, 1210, $6, $7, $8, $9)`,
    [
      id, userId, companyId, status === 'draft' ? null : `F-${id}`, status,
      header.vat_treatment ?? null, header.vat_registration_id ?? null, header.seller_vat_number ?? null, header.moms_ruta ?? null,
    ],
  )
  return id
}

beforeAll(async () => {
  const { companyId, userId: owner } = await seedCompany()
  const { companyId: otherCompanyId } = await seedCompany()
  await setActiveCompany(owner, companyId)
  seed = {
    companyId,
    owner,
    registration: await insertRegistration(companyId),
    otherRegistration: await insertRegistration(otherCompanyId),
  }
})

describe('an invoice under a VAT registration in another country', () => {
  it('validates its constraints: none is left NOT VALID', async () => {
    const { rows } = await getPool().query(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conname IN ('invoices_vat_registration_fkey', 'invoices_vat_registration_check', 'invoice_items_vat_account_check')
        ORDER BY conname`,
    )
    expect(rows).toEqual([
      { conname: 'invoice_items_vat_account_check', convalidated: true },
      { conname: 'invoices_vat_registration_check', convalidated: true },
      { conname: 'invoices_vat_registration_fkey', convalidated: true },
    ])
  })

  it('is stored with its registration, its number and no momsruta', async () => {
    await expect(insertInvoice(UNDER_REGISTRATION())).resolves.toBeDefined()
  })

  it('leaves an invoice under the Swedish number as it was', async () => {
    await expect(insertInvoice({ vat_treatment: 'standard_25', moms_ruta: '05' })).resolves.toBeDefined()
    await expect(insertInvoice({ vat_treatment: null })).resolves.toBeDefined()
  })

  it.each<[string, () => Header]>([
    ['the registration without its number', () => ({ ...UNDER_REGISTRATION(), seller_vat_number: null })],
    ['the registration with a momsruta', () => ({ ...UNDER_REGISTRATION(), moms_ruta: '35' })],
    ['the registration with a Swedish treatment', () => ({ ...UNDER_REGISTRATION(), vat_treatment: 'standard_25' })],
    ['the registration with no treatment', () => ({ ...UNDER_REGISTRATION(), vat_treatment: null })],
    ['the treatment without the registration', () => ({ ...UNDER_REGISTRATION(), vat_registration_id: null })],
    ['the treatment alone, as a writer that copies the header would leave it', () => ({ vat_treatment: 'foreign_registration' })],
    ['a number on an invoice under the Swedish number', () => ({ vat_treatment: 'standard_25', seller_vat_number: 'NL123456789B13' })],
  ])('refuses %s', async (_name, header) => {
    await expect(insertInvoice(header())).rejects.toThrow(/invoices_vat_registration_check/)
  })

  it("refuses another company's registration", async () => {
    await expect(
      insertInvoice({ ...UNDER_REGISTRATION(), vat_registration_id: seed.otherRegistration }),
    ).rejects.toThrow(/invoices_vat_registration_fkey/)
  })

  it('keeps the registration while an invoice names it, archived or not', async () => {
    const { companyId, userId } = await seedCompany()
    const registration = await insertRegistration(companyId)
    await insertInvoice({ ...UNDER_REGISTRATION(), vat_registration_id: registration }, companyId, userId)
    const remove = () => getPool().query('DELETE FROM public.vat_registrations WHERE id = $1', [registration])
    await expect(remove()).rejects.toThrow(/invoices_vat_registration_fkey/)
    await expect(
      getPool().query('UPDATE public.vat_registrations SET archived_at = now() WHERE id = $1', [registration]),
    ).resolves.toMatchObject({ rowCount: 1 })
    await getPool().query('DELETE FROM public.invoices WHERE vat_registration_id = $1', [registration])
    await expect(remove()).resolves.toMatchObject({ rowCount: 1 })
  })

  it('goes with its company when a sandbox is torn down', async () => {
    const { companyId, userId } = await seedCompany()
    await getPool().query('INSERT INTO public.company_settings (user_id, company_id, is_sandbox) VALUES ($1, $2, true)', [
      userId, companyId,
    ])
    const registration = await insertRegistration(companyId)
    const invoice = await insertInvoice(
      { ...UNDER_REGISTRATION(), vat_registration_id: registration, status: 'sent' }, companyId, userId,
    )
    await runAsServiceRole((client) => client.query('SELECT public.cleanup_sandbox_user($1)', [userId]))
    const { rows } = await getPool().query(
      'SELECT id FROM public.invoices WHERE id = $1 UNION ALL SELECT id FROM public.vat_registrations WHERE id = $2',
      [invoice, registration],
    )
    expect(rows).toEqual([])
  })
})

describe('invoice_items.vat_account', () => {
  async function insertItem(vatAccount: string | null): Promise<void> {
    const invoice = await insertInvoice(UNDER_REGISTRATION())
    await getPool().query(
      `INSERT INTO public.invoice_items (invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount, vat_account)
       VALUES ($1, 0, 'Hundfoder 12 kg', 10, 'st', 100, 1000, 21, 210, $2)`,
      [invoice, vatAccount],
    )
  }

  it.each([['none', null], ['one of the free VAT accounts', '2680'], ['one next to the settlement accounts', '2671']])(
    'takes %s',
    async (_name, account) => {
      await expect(insertItem(account)).resolves.toBeUndefined()
    },
  )

  it.each([
    ['a Swedish output VAT account', '2611'],
    ['a Swedish input VAT account', '2641'],
    ['the Swedish settlement account', '2650'],
    ['the OSS account', '2670'],
    ['a sales account', '3110'],
    ['a name', '2680 NL'],
    ['an empty one', ''],
  ])('refuses %s', async (_name, account) => {
    await expect(insertItem(account)).rejects.toThrow(/invoice_items_vat_account_check/)
  })
})

describe('a corrected VAT number', () => {
  it('reaches the drafts that print it, whoever corrects it, and never an issued invoice', async () => {
    const { companyId, userId } = await seedCompany()
    await setActiveCompany(userId, companyId)
    const registration = await insertRegistration(companyId)
    const french = await insertRegistration(companyId, 'FR', 'FR12345678901')
    const header = { ...UNDER_REGISTRATION(), vat_registration_id: registration }
    const draft = await insertInvoice(header, companyId, userId)
    const sent = await insertInvoice({ ...header, status: 'sent' }, companyId, userId)
    const paid = await insertInvoice({ ...header, status: 'paid' }, companyId, userId)
    const other = await insertInvoice(
      { ...header, vat_registration_id: french, seller_vat_number: 'FR12345678901' }, companyId, userId,
    )

    // Read inside the member's own transaction: the helper rolls it back.
    const printed = await withUserContext(userId, async (client) => {
      const updated = await client.query(`UPDATE public.vat_registrations SET vat_number = 'NL123456789B99' WHERE id = $1`, [
        registration,
      ])
      expect(updated.rowCount).toBe(1)
      const { rows } = await client.query<{ id: string; seller_vat_number: string }>(
        'SELECT id, seller_vat_number FROM public.invoices WHERE company_id = $1',
        [companyId],
      )
      return Object.fromEntries(rows.map((row) => [row.id, row.seller_vat_number]))
    })
    expect(printed).toEqual({
      [draft]: 'NL123456789B99',
      [sent]: 'NL123456789B13',
      [paid]: 'NL123456789B13',
      [other]: 'FR12345678901',
    })
  })

  it('touches no draft when something else on the registration changes', async () => {
    const draft = await insertInvoice(UNDER_REGISTRATION())
    const stamp = async () =>
      (await getPool().query<{ updated_at: Date }>('SELECT updated_at FROM public.invoices WHERE id = $1', [draft])).rows[0]
        .updated_at
    const before = await stamp()
    await getPool().query(`UPDATE public.vat_registrations SET rates = '{21}', vat_number = vat_number WHERE id = $1`, [
      seed.registration,
    ])
    expect(await stamp()).toEqual(before)
  })
})
