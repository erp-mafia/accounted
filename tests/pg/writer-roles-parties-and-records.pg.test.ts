/**
 * 20270101103900_writer_roles_parties_and_records.sql
 *
 * A viewer reads, and the invoicing role writes only through the service-role
 * client of its invoice routes. The party register (parties, party_facts,
 * party_identities, party_decisions, counterparty_aliases) and four tables of
 * records (salary_payment_files, vacation_liability_remeasurements,
 * arkiv_findings, booking_template_usage) carry the table-level writer guard,
 * enforce_company_writer_role. Writers, the service role and trigger cascades
 * keep every door.
 *
 * The last suite reads the schema: a company table whose write policies ask
 * for a membership only carries the guard, or is listed there with the reason
 * every member may write it.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from '@/tests/pg/fixtures'

type Role = 'member' | 'viewer' | 'invoicer'

interface Register {
  companyId: string
  owner: string
  member: string
  viewer: string
  invoicer: string
  partyId: string
}

/** A company with one member of each role and a suggested party that holds one bankgiro. */
async function seedRegister(): Promise<Register> {
  const { userId: owner, companyId } = await seedCompany()
  const add = async (role: Role) => {
    const userId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId, role })
    await setActiveCompany(userId, companyId)
    return userId
  }
  await setActiveCompany(owner, companyId)
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.parties (company_id, user_id, display_name, kind, status, origin)
     VALUES ($1, $2, 'Leverantör AB', 'company', 'suggested', 'ledger') RETURNING id`,
    [companyId, owner],
  )
  const partyId = rows[0]!.id
  await getPool().query(
    `INSERT INTO public.party_identities (party_id, company_id, user_id, scheme, value, status, source, seen_count)
     VALUES ($1, $2, $3, 'bankgiro', '53170900', 'known', 'document', 3)`,
    [partyId, companyId, owner],
  )
  await getPool().query(
    `INSERT INTO public.party_facts (party_id, company_id, user_id, field, value, source)
     VALUES ($1, $2, $3, 'legal_name', '"Leverantör AB"', 'user')`,
    [partyId, companyId, owner],
  )
  await getPool().query(
    `INSERT INTO public.party_decisions (party_id, company_id, user_id, kind) VALUES ($1, $2, $3, 'confirm')`,
    [partyId, companyId, owner],
  )
  await insertAlias(getPool(), companyId)
  return { companyId, owner, member: await add('member'), viewer: await add('viewer'), invoicer: await add('invoicer'), partyId }
}

function insertAlias(db: Pick<PoolClient, 'query'>, companyId: string) {
  return db.query(
    `INSERT INTO public.counterparty_aliases (company_id, alias_key, sample_text, kind, source, confidence, band)
     VALUES ($1, $2, 'LEVERANTOR AB', 'merchant', 'rule', 0.9, 'link')`,
    [companyId, randomUUID()],
  )
}

const INSERTS: Record<string, (c: PoolClient, r: Register, userId: string) => Promise<unknown>> = {
  parties: (c, r, userId) =>
    c.query(`INSERT INTO public.parties (company_id, user_id, display_name, origin) VALUES ($1, $2, 'Ny AB', 'manual')`, [
      r.companyId,
      userId,
    ]),
  party_identities: (c, r, userId) =>
    c.query(
      `INSERT INTO public.party_identities (party_id, company_id, user_id, scheme, value, status, source, seen_count)
       VALUES ($1, $2, $3, 'bankgiro', '99999999', 'known', 'user', 999)`,
      [r.partyId, r.companyId, userId],
    ),
  party_facts: (c, r, userId) =>
    c.query(
      `INSERT INTO public.party_facts (party_id, company_id, user_id, field, value, source)
       VALUES ($1, $2, $3, 'note', '"x"', 'user')`,
      [r.partyId, r.companyId, userId],
    ),
  party_decisions: (c, r, userId) =>
    c.query(`INSERT INTO public.party_decisions (party_id, company_id, user_id, kind) VALUES ($1, $2, $3, 'label')`, [
      r.partyId,
      r.companyId,
      userId,
    ]),
  counterparty_aliases: (c, r) => insertAlias(c, r.companyId),
}

const UPDATES: Record<string, string> = {
  parties: `UPDATE public.parties SET display_name = 'Annan AB' WHERE company_id = $1`,
  party_identities: `UPDATE public.party_identities SET value = '99999998' WHERE company_id = $1 AND value = '53170900'`,
  party_facts: `UPDATE public.party_facts SET value = '"Annan AB"' WHERE company_id = $1`,
  party_decisions: `UPDATE public.party_decisions SET note = 'x' WHERE company_id = $1`,
  counterparty_aliases: `UPDATE public.counterparty_aliases SET display_name = 'Annan AB' WHERE company_id = $1`,
}

const PARTY_TABLES = Object.keys(INSERTS)

describe('the party register is written only by writers (pg)', () => {
  it.each(PARTY_TABLES)("refuses a viewer's insert, update and delete in %s", async (table) => {
    const r = await seedRegister()
    const refused = { code: '42501' }
    await expect(withUserContext(r.viewer, (c) => INSERTS[table]!(c, r, r.viewer))).rejects.toMatchObject(refused)
    await expect(withUserContext(r.viewer, (c) => c.query(UPDATES[table]!, [r.companyId]))).rejects.toMatchObject(refused)
    await expect(
      withUserContext(r.viewer, (c) => c.query(`DELETE FROM public.${table} WHERE company_id = $1`, [r.companyId])),
    ).rejects.toMatchObject(refused)
  })

  it.each(PARTY_TABLES)("refuses the invoicing role's insert in %s", async (table) => {
    const r = await seedRegister()
    await expect(withUserContext(r.invoicer, (c) => INSERTS[table]!(c, r, r.invoicer))).rejects.toMatchObject({ code: '42501' })
  })

  it.each(PARTY_TABLES)('still takes an insert, an update and a delete from an owner and a member in %s', async (table) => {
    const r = await seedRegister()
    for (const userId of [r.owner, r.member]) {
      await withUserContext(userId, async (c) => {
        await INSERTS[table]!(c, r, userId)
        expect((await c.query(UPDATES[table]!, [r.companyId])).rowCount).toBeGreaterThan(0)
        expect((await c.query(`DELETE FROM public.${table} WHERE company_id = $1`, [r.companyId])).rowCount).toBeGreaterThan(0)
      })
    }
  })

  it('still takes a write on the service path', async () => {
    const r = await seedRegister()
    await runAsServiceRole(async (c) => {
      for (const table of PARTY_TABLES) await INSERTS[table]!(c, r, r.owner)
    })
  })

  it('still lets a viewer read the register', async () => {
    const r = await seedRegister()
    const seen = await withUserContext(r.viewer, async (c) =>
      (await c.query<{ value: string }>(`SELECT value FROM public.party_identities WHERE company_id = $1`, [r.companyId])).rows,
    )
    expect(seen).toEqual([{ value: '53170900' }])
  })
})

describe('the flows that write the register keep working for a member (pg)', () => {
  it('promotes a party to a supplier with the bankgiro the register holds', async () => {
    const r = await seedRegister()
    const bankgiro = await withUserContext(r.member, async (c) => {
      await c.query(`SELECT public.promote_parties($1, $2, $3::jsonb)`, [
        r.companyId,
        r.member,
        JSON.stringify([{ party_id: r.partyId, roles: ['supplier'] }]),
      ])
      const { rows } = await c.query<{ bankgiro: string }>(`SELECT bankgiro FROM public.suppliers WHERE party_id = $1`, [r.partyId])
      return rows[0]!.bankgiro
    })
    expect(bankgiro).toBe('5317-0900')
  })

  it('gives a new supplier its party through the role link trigger', async () => {
    const r = await seedRegister()
    const partyId = await withUserContext(r.member, async (c) => {
      const { rows } = await c.query<{ party_id: string | null }>(
        `INSERT INTO public.suppliers (company_id, user_id, name) VALUES ($1, $2, 'Ny leverantör') RETURNING party_id`,
        [r.companyId, r.member],
      )
      return rows[0]!.party_id
    })
    expect(partyId).toBeTruthy()
  })
})

/** Company tables every member may write, each with the reason. The byrå tables have their own role functions. */
const EVERY_MEMBER_WRITES: Record<string, string> = {
  agent_conversations: 'a viewer chats with the assistant too, read-only',
  byra_client_agreements: 'byra_time_teams(): those who manage the byrå',
  byra_client_kyc: 'byra_task_clients(true): byrå staff who may write',
  byra_invoicing: 'byra_time_teams(): those who manage the byrå',
  byra_task_completions: 'byra_task_clients(true): byrå staff who may write',
  byra_task_rules: 'byra_task_clients(true): byrå staff who may write',
  byra_time_entries: "a byrå member's own hours",
  client_connect_links: 'byra_task_clients(true): byrå staff who may write',
  community_feedback: "the person's own feedback",
  company_attest_substitutes: 'an attester names their own substitute, and a viewer can be an attester',
  legal_acceptances: "the person's own acceptance",
  notice_dismissals: "the person's own dismissed notices",
  pending_operations: "the person's own assistant proposals; committing one asks for a writer",
  transaction_assistant_reads: 'the assistant stores its reading when any member opens the row',
  whatsapp_phone_links: "the person's own phone link",
}

describe('a company table takes writes from writers only, unless it says why not (pg)', () => {
  it('every table whose write policies ask for a membership only carries the writer guard', async () => {
    const { rows } = await getPool().query<{ table_name: string }>(`
      SELECT DISTINCT c.relname AS table_name
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      CROSS JOIN LATERAL (
        SELECT concat_ws(' ', pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) AS expr
      ) e
      WHERE c.relnamespace = 'public'::regnamespace
        AND p.polpermissive
        AND (p.polroles = '{0}' OR 'authenticated'::regrole = ANY (p.polroles))
        AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped
        )
        AND CASE p.polcmd
          WHEN 'a' THEN has_any_column_privilege('authenticated', c.oid, 'INSERT')
          WHEN 'w' THEN has_any_column_privilege('authenticated', c.oid, 'UPDATE')
          WHEN 'd' THEN has_table_privilege('authenticated', c.oid, 'DELETE')
          WHEN '*' THEN has_any_column_privilege('authenticated', c.oid, 'INSERT, UPDATE')
            OR has_table_privilege('authenticated', c.oid, 'DELETE')
          ELSE false
        END
        AND (
          e.expr !~* '(can_write|role|caller_is_|is_company_owner|is_company_admin|^false( false)?$)'
          -- A role asked for beside an OR is not asked of everyone.
          OR e.expr ~* '(can_write|caller_is_\\w+|is_company_owner|is_company_admin)\\([^()]*\\) OR '
          OR e.expr ~* ' OR \\(*\\w*(can_write|caller_is_\\w+|is_company_owner|is_company_admin)\\('
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_trigger t
          JOIN pg_proc f ON f.oid = t.tgfoid
          WHERE t.tgrelid = c.oid AND t.tgenabled <> 'D' AND f.proname LIKE 'enforce_company_writer_role%'
        )
      ORDER BY 1`)
    expect(rows.map((r) => r.table_name)).toEqual(Object.keys(EVERY_MEMBER_WRITES).sort())
  })
})
