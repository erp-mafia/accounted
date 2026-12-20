import { randomUUID } from 'crypto'
import { describe, it, expect } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertDraftJournalEntry, seedCompany } from './fixtures'

/**
 * Covers 20261220151700_webshop_payment_method_not_booked: a payment method a
 * store sets to Bokförs inte här (mode 'not_booked') hides its open and its
 * new rows, never a refund of an order booked here, and turning the setting
 * off shows the ones the rule hid. Unit tests mock Supabase and never meet the
 * triggers.
 */

const STORE = 'butik.example.se'
const NOT_BOOKED = { mode: 'not_booked' }

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }

async function insertRow(
  companyId: string,
  userId: string,
  row: {
    method: string | null
    title?: string | null
    store?: string
    type?: 'order' | 'refund'
    date?: string
    marked?: boolean
    hidden?: boolean
    entry?: string
    invoice?: string
    parent?: string
  },
  db: Queryable = getPool(),
): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO public.webshop_orders
       (company_id, user_id, platform, store_scope, row_type, external_id, platform_order_id, order_number,
        status, is_paid, order_date, currency, total, payment_method, payment_method_title,
        manually_booked_at, hidden_at, hidden_by, journal_entry_id, invoice_id, parent_order_id)
     VALUES ($1, $2, 'woocommerce', $3, $4, $5, '1', '1', 'completed', true, $6, 'SEK', 100, $7, $8,
             CASE WHEN $9 THEN now() END, CASE WHEN $10 THEN now() END, CASE WHEN $10 THEN $2::uuid END,
             $11, $12, $13)
     RETURNING id`,
    [
      companyId,
      userId,
      row.store ?? STORE,
      row.type ?? 'order',
      `woo_${randomUUID()}`,
      row.date ?? '2026-12-01',
      row.method,
      row.title ?? null,
      row.marked ?? false,
      row.hidden ?? false,
      row.entry ?? null,
      row.invoice ?? null,
      row.parent ?? null,
    ],
  )
  return rows[0].id as string
}

async function insertInvoice(companyId: string, userId: string): Promise<string> {
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Webbkund', 'swedish_business')`,
    [customerId, userId, companyId],
  )
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_date, due_date,
       currency, vat_treatment, vat_rate, subtotal, vat_amount, total, status)
     VALUES ($1, $2, $3, $4, '2026-12-01', '2026-12-31', 'SEK', 'standard_25', 25, 80, 20, 100, 'draft')`,
    [id, userId, companyId, customerId],
  )
  return id
}

/** A company with an entry and an invoice an order can be booked or invoiced on. */
async function seedBooks() {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const entry = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId, sourceType: 'webshop_order' })
  return { userId, companyId, entry, invoice: await insertInvoice(companyId, userId) }
}

/** What PUT /api/webshop-orders/settings writes. */
async function saveSettings(db: Queryable, companyId: string, userId: string, map: Record<string, unknown>) {
  await db.query(
    `INSERT INTO public.webshop_store_settings (company_id, user_id, platform, store_scope, payment_method_account_map)
     VALUES ($1, $2, 'woocommerce', $3, $4::jsonb)
     ON CONFLICT (company_id, platform, store_scope)
     DO UPDATE SET payment_method_account_map = EXCLUDED.payment_method_account_map`,
    [companyId, userId, STORE, JSON.stringify(map)],
  )
}

/** What PUT /api/webshop-orders/[id]/hidden writes. */
async function setHidden(id: string, userId: string | null) {
  await getPool().query(
    `UPDATE public.webshop_orders
        SET hidden_at = CASE WHEN $2::uuid IS NOT NULL THEN now() END, hidden_by = $2
      WHERE id = $1`,
    [id, userId],
  )
}

/** What Markera som bokförd writes, with or without a verifikat named. */
async function mark(id: string, entry: string | null) {
  await getPool().query(
    `UPDATE public.webshop_orders SET manually_booked_at = now(), manually_booked_journal_entry_id = $2 WHERE id = $1`,
    [id, entry],
  )
}

/** Where a row stands: shown, hidden by the rule, or hidden by a person. */
async function standing(db: Queryable, id: string): Promise<'shown' | 'rule' | 'person'> {
  const { rows } = await db.query(
    `SELECT hidden_at IS NOT NULL AS hidden, hidden_by_payment_method AS rule FROM public.webshop_orders WHERE id = $1`,
    [id],
  )
  if (!rows[0].hidden) {
    expect(rows[0].rule).toBe(false)
    return 'shown'
  }
  return rows[0].rule ? 'rule' : 'person'
}

/**
 * Two writes at the same moment: `first` runs in a transaction left open,
 * `second` in a session of its own, and the first commits only when the second
 * waits for it. Answers what the second answered.
 */
async function overlapping<T>(first: (db: Queryable) => Promise<unknown>, second: () => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(`SELECT pg_backend_pid() AS pid`)
    await first(client)
    const waiting = second()
    waiting.catch(() => {})
    for (let tries = 0; ; tries++) {
      const blocked = await getPool().query(
        `SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))`,
        [rows[0].pid],
      )
      if (blocked.rows.length > 0) break
      if (tries === 100) throw new Error('the second write did not wait for the first')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    await client.query('COMMIT')
    return await waiting
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

describe('a payment method set to Bokförs inte här', () => {
  it('hides the open rows of that method in that store, and shows them again when it is turned off', async () => {
    const { userId, companyId } = await seedCompany()
    const other = await seedCompany()
    const order = await insertRow(companyId, userId, { method: 'till_card' })
    const refund = await insertRow(companyId, userId, { method: 'till_card', type: 'refund' })
    const marked = await insertRow(companyId, userId, { method: 'till_card', marked: true })
    const byPerson = await insertRow(companyId, userId, { method: 'till_card', hidden: true })
    const web = await insertRow(companyId, userId, { method: 'stripe' })
    const otherStore = await insertRow(companyId, userId, { method: 'till_card', store: 'annan.example.se' })
    const otherCompany = await insertRow(other.companyId, other.userId, { method: 'till_card' })

    // As the member, through the RLS policies of both tables.
    await withUserContext(userId, async (client) => {
      await saveSettings(client, companyId, userId, { till_card: NOT_BOOKED, stripe: { mode: 'book', account: '1686' } })
      expect(await standing(client, order)).toBe('rule')
      expect(await standing(client, refund)).toBe('rule')
      expect(await standing(client, marked)).toBe('shown')
      expect(await standing(client, byPerson)).toBe('person')
      expect(await standing(client, web)).toBe('shown')
      expect(await standing(client, otherStore)).toBe('shown')
      const { rows } = await client.query(`SELECT hidden_by FROM public.webshop_orders WHERE id = $1`, [order])
      expect(rows[0].hidden_by).toBe(userId)

      await saveSettings(client, companyId, userId, { stripe: { mode: 'book', account: '1686' } })
      expect(await standing(client, order)).toBe('shown')
      expect(await standing(client, refund)).toBe('shown')
      expect(await standing(client, byPerson)).toBe('person')
    })
    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED })
    expect(await standing(getPool(), otherCompany)).toBe('shown')
  })

  it('stores a new row hidden, and only for that method', async () => {
    const { userId, companyId } = await seedCompany()
    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED, bacs: { mode: 'invoice' } })
    expect(await standing(getPool(), await insertRow(companyId, userId, { method: 'till_card' }))).toBe('rule')
    expect(await standing(getPool(), await insertRow(companyId, userId, { method: 'bacs' }))).toBe('shown')
    expect(await standing(getPool(), await insertRow(companyId, userId, { method: 'stripe' }))).toBe('shown')
    expect(await standing(getPool(), await insertRow(companyId, userId, { method: null }))).toBe('shown')
  })

  it('leaves a row a person shows again alone, at the next sync and at the next save', async () => {
    const { userId, companyId } = await seedCompany()
    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED })
    const id = await insertRow(companyId, userId, { method: 'till_card' })
    await setHidden(id, null)
    expect(await standing(getPool(), id)).toBe('shown')
    // The sync's full refresh writes the same method again.
    await getPool().query(
      `UPDATE public.webshop_orders SET status = 'refunded', payment_method = 'till_card' WHERE id = $1`,
      [id],
    )
    expect(await standing(getPool(), id)).toBe('shown')
    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED, stripe: { mode: 'book', account: '1686' } })
    expect(await standing(getPool(), id)).toBe('shown')
    // Nor does a save of the country form, which leaves the methods out.
    await getPool().query(
      `INSERT INTO public.webshop_store_settings (company_id, user_id, platform, store_scope, country_account_rules)
       VALUES ($1, $2, 'woocommerce', $3, '[]'::jsonb)
       ON CONFLICT (company_id, platform, store_scope)
       DO UPDATE SET country_account_rules = EXCLUDED.country_account_rules`,
      [companyId, userId, STORE],
    )
    expect(await standing(getPool(), id)).toBe('shown')
  })

  it('counts a row hidden again (Ångra, Dölj) while the setting is on as hidden by the setting', async () => {
    const { userId, companyId } = await seedCompany()
    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED })
    const id = await insertRow(companyId, userId, { method: 'till_card' })
    await setHidden(id, null)
    await setHidden(id, userId)
    expect(await standing(getPool(), id)).toBe('rule')
    await saveSettings(getPool(), companyId, userId, {})
    expect(await standing(getPool(), id)).toBe('shown')
    // With the setting off, the person's choice is the person's.
    await setHidden(id, userId)
    expect(await standing(getPool(), id)).toBe('person')
  })

  it('never hides a row booked or invoiced here, nor a refund of one', async () => {
    const { userId, companyId, entry, invoice } = await seedBooks()
    const booked = await insertRow(companyId, userId, { method: 'till_card', entry })
    const invoiced = await insertRow(companyId, userId, { method: 'till_card', invoice })
    const open = await insertRow(companyId, userId, { method: 'till_card' })
    const refund = (parent: string, db?: Queryable) =>
      insertRow(companyId, userId, { method: 'till_card', type: 'refund', parent }, db)
    const before = [await refund(booked), await refund(invoiced), await refund(open)]
    // Marked as booked, some other way: on the till's daily report, which the mark may name.
    const onReport = await insertRow(companyId, userId, { method: 'till_card' })
    const markedOnly = await insertRow(companyId, userId, { method: 'till_card' })
    await mark(onReport, entry)
    await mark(markedOnly, null)
    const ofMarked = [await refund(onReport), await refund(markedOnly)]

    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED })
    expect(await standing(getPool(), booked)).toBe('shown')
    expect(await standing(getPool(), invoiced)).toBe('shown')
    // The sale and its VAT are in the books: the refund belongs there too.
    expect(await standing(getPool(), before[0])).toBe('shown')
    expect(await standing(getPool(), before[1])).toBe('shown')
    expect(await standing(getPool(), before[2])).toBe('rule')
    // A return in the till is on the till's own report: shown, it would be booked twice.
    expect(await standing(getPool(), ofMarked[0])).toBe('rule')
    expect(await standing(getPool(), ofMarked[1])).toBe('rule')
    expect(await standing(getPool(), await refund(onReport))).toBe('rule')

    // The same for refunds the sync (the service role) stores from then on.
    const after = await runAsServiceRole(async (client) => [
      await refund(booked, client),
      await refund(invoiced, client),
      await refund(open, client),
    ])
    expect(await standing(getPool(), after[0])).toBe('shown')
    expect(await standing(getPool(), after[1])).toBe('shown')
    expect(await standing(getPool(), after[2])).toBe('rule')

    // One a person hides is the person's: the setting does not cover it.
    await setHidden(after[0], userId)
    expect(await standing(getPool(), after[0])).toBe('person')
  })

  it('never reads or writes across companies through a refund linked to another company\'s order', async () => {
    const { userId, companyId, entry } = await seedBooks()
    const other = await seedCompany()
    const refundOf = (parent: string) =>
      insertRow(other.companyId, other.userId, { method: 'till_card', type: 'refund', parent })
    const booked = await insertRow(companyId, userId, { method: 'till_card', entry })
    const open = await insertRow(companyId, userId, { method: 'till_card' })
    const before = await refundOf(booked)

    // The other company's setting does not read this company's order as booked.
    await saveSettings(getPool(), other.companyId, other.userId, { till_card: NOT_BOOKED })
    expect(await standing(getPool(), before)).toBe('rule')
    expect(await standing(getPool(), await refundOf(booked))).toBe('rule')

    // Nor does this company's booking show the other company's refund.
    const waiting = await refundOf(open)
    await getPool().query(`UPDATE public.webshop_orders SET journal_entry_id = $2 WHERE id = $1`, [open, entry])
    expect(await standing(getPool(), waiting)).toBe('rule')
  })

  it('shows a hidden refund once its order is booked or invoiced here', async () => {
    const { userId, companyId, entry, invoice } = await seedBooks()
    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED })
    for (const [column, value] of [
      ['journal_entry_id', entry],
      ['invoice_id', invoice],
    ]) {
      const order = await insertRow(companyId, userId, { method: 'till_card' })
      const refund = await insertRow(companyId, userId, { method: 'till_card', type: 'refund', parent: order })
      const byPerson = await insertRow(companyId, userId, { method: 'till_card', type: 'refund', parent: order, hidden: true })
      const ofAnother = await insertRow(companyId, userId, { method: 'till_card', type: 'refund' })
      expect(await standing(getPool(), refund)).toBe('rule')

      // Visa igen on the order, then Bokför or Skapa faktura, as the member.
      await setHidden(order, null)
      await withUserContext(userId, async (client) => {
        await client.query(`UPDATE public.webshop_orders SET ${column} = $2 WHERE id = $1`, [order, value])
        expect(await standing(client, refund)).toBe('shown')
        expect(await standing(client, byPerson)).toBe('person')
        expect(await standing(client, ofAnother)).toBe('rule')
      })
    }

    // Shown again and marked as booked on the till's report: the refund stays with the setting.
    const marked = await insertRow(companyId, userId, { method: 'till_card' })
    const ofMarked = await insertRow(companyId, userId, { method: 'till_card', type: 'refund', parent: marked })
    await setHidden(marked, null)
    await mark(marked, entry)
    expect(await standing(getPool(), ofMarked)).toBe('rule')

    // A refund stored before its order is linked to it by a later sync.
    const booked = await insertRow(companyId, userId, { method: 'till_card', entry })
    const early = await insertRow(companyId, userId, { method: 'till_card', type: 'refund' })
    expect(await standing(getPool(), early)).toBe('rule')
    await getPool().query(`UPDATE public.webshop_orders SET parent_order_id = $2 WHERE id = $1`, [early, booked])
    expect(await standing(getPool(), early)).toBe('shown')
  })

  it.each([
    ['on, the first setting the store saves', null, { till_card: NOT_BOOKED }, 'rule'],
    ['on', {}, { till_card: NOT_BOOKED }, 'rule'],
    ['off', { till_card: NOT_BOOKED }, {}, 'shown'],
  ])('decides a row stored while the setting is turned %s on the new setting', async (_turned, before, after, expected) => {
    for (const saveStartsFirst of [true, false]) {
      const { userId, companyId } = await seedCompany()
      if (before) await saveSettings(getPool(), companyId, userId, before)
      const store = (db?: Queryable) => insertRow(companyId, userId, { method: 'till_card' }, db)
      const save = (db: Queryable) => saveSettings(db, companyId, userId, after)

      let id = ''
      if (saveStartsFirst) id = await overlapping(save, () => store())
      else await overlapping(async (db) => { id = await store(db) }, () => save(getPool()))
      expect(await standing(getPool(), id)).toBe(expected)
    }
  })

  it('shows the refund of an order that is being booked while the setting is saved, or while the refund is stored', async () => {
    const { userId, companyId, entry } = await seedBooks()
    const book = (id: string) => (db: Queryable) =>
      db.query(`UPDATE public.webshop_orders SET journal_entry_id = $2 WHERE id = $1`, [id, entry])
    const refundOf = (parent: string) => insertRow(companyId, userId, { method: 'till_card', type: 'refund', parent })

    const order = await insertRow(companyId, userId, { method: 'till_card' })
    const refund = await refundOf(order)
    await overlapping(book(order), () => saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED }))
    expect(await standing(getPool(), order)).toBe('shown')
    expect(await standing(getPool(), refund)).toBe('shown')

    // With the setting on: a person shows an order again and books it.
    const shownAgain = await insertRow(companyId, userId, { method: 'till_card' })
    await setHidden(shownAgain, null)
    expect(await standing(getPool(), await overlapping(book(shownAgain), () => refundOf(shownAgain)))).toBe('shown')
  })

  it('follows the method when the store changes it', async () => {
    const { userId, companyId } = await seedCompany()
    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED })
    const setMethod = (id: string, method: string) =>
      getPool().query(`UPDATE public.webshop_orders SET payment_method = $2 WHERE id = $1`, [id, method])

    const id = await insertRow(companyId, userId, { method: null })
    await setMethod(id, 'till_card')
    expect(await standing(getPool(), id)).toBe('rule')
    await setMethod(id, 'stripe')
    expect(await standing(getPool(), id)).toBe('shown')

    // One a person hid stays hidden whatever its method.
    const byPerson = await insertRow(companyId, userId, { method: 'till_card', hidden: true })
    await setMethod(byPerson, 'stripe')
    expect(await standing(getPool(), byPerson)).toBe('person')
  })
})

// Which methods and titles it lists: webshop-payment-methods-seen.pg.test.ts.
describe('webshop_store_payment_methods', () => {
  it('reads hidden rows too, each method by its newest title, for that store and its own company only', async () => {
    const { userId, companyId } = await seedCompany()
    const other = await seedCompany()
    await saveSettings(getPool(), companyId, userId, { till_card: NOT_BOOKED })
    await insertRow(companyId, userId, { method: 'till_card', title: 'Kort', date: '2026-11-01' })
    await insertRow(companyId, userId, { method: 'till_card', title: 'Kort i kassan', date: '2026-12-01' })
    await insertRow(companyId, userId, { method: 'stripe', title: 'Kort', store: 'annan.example.se' })

    const read = (asUser: string) =>
      withUserContext(asUser, async (client) => {
        const { rows } = await client.query(
          `SELECT method, title FROM public.webshop_store_payment_methods($1, 'woocommerce', $2)`,
          [companyId, STORE],
        )
        return rows
      })
    expect(await read(userId)).toEqual([{ method: 'till_card', title: 'Kort i kassan' }])
    expect(await read(other.userId)).toEqual([])
  })
})
