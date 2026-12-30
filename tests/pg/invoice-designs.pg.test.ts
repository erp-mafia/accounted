import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261229160510_invoice_designs (keys validated in
// 20261229160520, index in 20261229160530): members and the invoicing role
// read a company's designs, owners and admins alone change them, nobody
// deletes one; a live name is taken once per company; and no document can
// name another company's design.

interface Seed {
  companyId: string
  owner: string
  member: string
  invoicer: string
  otherCompanyId: string
  otherOwner: string
}

let seed: Seed

async function insertDesign(companyId: string, name: string, columns: Record<string, unknown> = {}): Promise<string> {
  const row = { id: randomUUID(), company_id: companyId, name, ...columns }
  const keys = Object.keys(row)
  await getPool().query(
    `INSERT INTO public.invoice_designs (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  )
  return row.id
}

beforeAll(async () => {
  const { companyId, userId: owner } = await seedCompany()
  const { companyId: otherCompanyId, userId: otherOwner } = await seedCompany()
  const member = await insertAuthUser()
  const invoicer = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: member, role: 'member' })
  await insertCompanyMember({ companyId, userId: invoicer, role: 'invoicer' })
  for (const userId of [owner, member, invoicer]) await setActiveCompany(userId, companyId)
  await setActiveCompany(otherOwner, otherCompanyId)
  seed = { companyId, owner, member, invoicer, otherCompanyId, otherOwner }
})

describe('invoice_designs', () => {
  it('starts as the standard look of a company that never changed it', async () => {
    const id = await insertDesign(seed.companyId, 'Förvald')
    const { rows } = await getPool().query('SELECT * FROM public.invoice_designs WHERE id = $1', [id])
    expect(rows[0]).toMatchObject({
      logo_url: null, show_logo: true, logo_size: 'standard', primary_color: '#1a1a1a', accent_color: '#666666',
      font_family: 'Helvetica', layout: 'standard', header_text: null, footer_text: null, archived_at: null,
    })
  })

  it('takes a live name once per company, whatever its case, and again once archived', async () => {
    const first = await insertDesign(seed.companyId, 'Webbutiken')
    await expect(insertDesign(seed.companyId, 'webbutiken')).rejects.toThrow(/invoice_designs_one_live_per_name/)
    await expect(insertDesign(seed.otherCompanyId, 'Webbutiken')).resolves.toBeDefined()
    await getPool().query('UPDATE public.invoice_designs SET archived_at = now() WHERE id = $1', [first])
    await expect(insertDesign(seed.companyId, 'Webbutiken')).resolves.toBeDefined()
  })

  it.each([
    ['an empty name', { name: '' }, /name_check/],
    ['a name with spaces around it', { name: ' A' }, /name_check/],
    ['a size there is none of', { logo_size: 'huge' }, /logo_size_check/],
    ['a colour by name', { primary_color: 'red' }, /primary_color_check/],
    ['a short colour', { accent_color: '#fff' }, /accent_color_check/],
    ['a font there is none of', { font_family: 'Comic Sans' }, /font_family_check/],
    ['a layout there is none of', { layout: 'fancy' }, /layout_check/],
    ['a header longer than its line', { header_text: 'x'.repeat(201) }, /header_text_check/],
    ['a footer longer than its line', { footer_text: 'x'.repeat(501) }, /footer_text_check/],
  ])('refuses %s', async (_what, columns, message) => {
    await expect(insertDesign(seed.companyId, 'Fel', columns)).rejects.toThrow(message)
  })

  it('is read by everyone who invoices for the company, and by nobody else', async () => {
    const id = await insertDesign(seed.companyId, 'Läses')
    const seen = (userId: string) =>
      withUserContext(userId, async (client) =>
        (await client.query('SELECT id FROM public.invoice_designs WHERE id = $1', [id])).rowCount)
    for (const userId of [seed.owner, seed.member, seed.invoicer]) expect(await seen(userId)).toBe(1)
    expect(await seen(seed.otherOwner)).toBe(0)
  })

  it('is changed by owners and admins alone, and deleted by nobody', async () => {
    const id = await insertDesign(seed.companyId, 'Ändras')
    const insert = (userId: string, companyId: string, name: string) =>
      withUserContext(userId, (client) =>
        client.query('INSERT INTO public.invoice_designs (company_id, name) VALUES ($1, $2)', [companyId, name]))
    const rename = (userId: string) =>
      withUserContext(userId, async (client) =>
        (await client.query(`UPDATE public.invoice_designs SET header_text = 'x' WHERE id = $1`, [id])).rowCount)

    await expect(insert(seed.owner, seed.companyId, 'Av ägaren')).resolves.toBeDefined()
    expect(await rename(seed.owner)).toBe(1)
    await expect(insert(seed.owner, seed.otherCompanyId, 'Hos någon annan')).rejects.toThrow()
    for (const userId of [seed.member, seed.invoicer, seed.otherOwner]) {
      await expect(insert(userId, seed.companyId, 'Av en annan')).rejects.toThrow()
      expect(await rename(userId).catch(() => 0)).toBe(0)
    }
    await expect(
      withUserContext(seed.owner, (client) => client.query('DELETE FROM public.invoice_designs WHERE id = $1', [id])),
    ).rejects.toThrow(/permission denied/)
  })
})

describe('invoice_design_id on a document', () => {
  it.each(['invoices', 'sales_orders', 'recurring_invoice_schedules'])(
    'on %s is a key to a design of the same company, checked for every row',
    async (table) => {
      const { rows } = await getPool().query(
        `SELECT convalidated, pg_get_constraintdef(oid) AS definition
           FROM pg_constraint
          WHERE conrelid = $1::regclass AND conname = $2`,
        [`public.${table}`, `${table}_invoice_design_fkey`],
      )
      expect(rows).toEqual([
        {
          convalidated: true,
          definition:
            'FOREIGN KEY (invoice_design_id, company_id) REFERENCES invoice_designs(id, company_id)' +
            (table === 'sales_orders' ? ' ON DELETE SET NULL (invoice_design_id)' : ''),
        },
      ])
    },
  )

  it('takes the company\'s own design on an order and refuses another company\'s', async () => {
    const own = await insertDesign(seed.companyId, 'Egen')
    const foreign = await insertDesign(seed.otherCompanyId, 'Främmande')
    const insertOrder = (designId: string) =>
      getPool().query(
        `INSERT INTO public.sales_orders (company_id, user_id, order_date, invoice_design_id) VALUES ($1, $2, '2026-12-29', $3)`,
        [seed.companyId, seed.owner, designId],
      )
    await expect(insertOrder(own)).resolves.toBeDefined()
    await expect(insertOrder(foreign)).rejects.toThrow(/sales_orders_invoice_design_fkey/)
  })

  it('on an order lets go when the design is removed with its company', async () => {
    const design = await insertDesign(seed.otherCompanyId, 'Följer med')
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO public.sales_orders (company_id, user_id, order_date, invoice_design_id) VALUES ($1, $2, '2026-12-29', $3)`,
        [seed.otherCompanyId, seed.otherOwner, design],
      )
      // The delete that takes a design leaves the order, in the standard look.
      await client.query('DELETE FROM public.invoice_designs WHERE id = $1', [design])
      const { rows } = await client.query('SELECT invoice_design_id FROM public.sales_orders WHERE company_id = $1', [seed.otherCompanyId])
      expect(rows.map((row) => row.invoice_design_id)).toEqual(rows.map(() => null))
      expect(rows.length).toBeGreaterThan(0)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('is indexed on invoices, where the key is looked up', async () => {
    const { rows } = await getPool().query(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'invoices' AND indexdef LIKE '%invoice_design_id%'`,
    )
    expect(rows).toHaveLength(1)
  })
})
