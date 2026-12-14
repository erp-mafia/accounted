/**
 * Attest per supplier (migration 20261213174500): a supplier set to always
 * needs attest on every invoice whatever the amount, one set to never on
 * none, every other supplier follows the threshold.
 *
 *   1. the database's ruling (supplier_invoice_attest_ruling) and the
 *      TypeScript rule (invoiceNeedsAttest in attest-policy.ts) agree on
 *      whether the policy governs an invoice, case by case;
 *   2. attest_supplier_invoice: a never supplier's large invoice is attested
 *      in one click by anyone who keeps the books, an always supplier's small
 *      one is refused to its registrant and attested by an attester;
 *   3. the column takes only supplier ids and always or never, and a change
 *      of it, or a move of the row to another company, only the company's
 *      own suppliers, whoever writes the row (guard_attest_supplier_rules);
 *      a deleted supplier's rule stays until the rules change;
 *   4. save_company_attest_policy keeps the rules when left out, replaces
 *      them when given, an owner saves them and a member cannot, and the
 *      policy's audit logs a change of them alone.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { invoiceNeedsAttest, type AttestPolicy, type SupplierAttestRule } from '@/lib/supplier-invoices/attest-policy'
import { insertAuthUser, insertCompany, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'
import { getClient, getPool, withUserContext } from './setup'

interface World {
  ownerId: string
  annaId: string
  cillaId: string
  companyId: string
  alwaysId: string
  neverId: string
  otherId: string
}

/** A company under faktureringsmetoden: the owner, Anna who attests, Cilla who registers, and three suppliers. */
async function seedWorld(): Promise<World> {
  const { userId: ownerId, companyId } = await seedCompany()
  const [annaId, cillaId] = [await insertAuthUser(), await insertAuthUser()]
  for (const userId of [annaId, cillaId]) await insertCompanyMember({ companyId, userId, role: 'member' })
  for (const id of [ownerId, annaId, cillaId]) await setActiveCompany(id, companyId)
  await getPool().query(
    `INSERT INTO public.company_settings (company_id, entity_type, vat_registered, accounting_method)
     VALUES ($1, 'aktiebolag', true, 'accrual')
     ON CONFLICT (company_id) DO UPDATE SET accounting_method = EXCLUDED.accounting_method`,
    [companyId],
  )
  const supplier = async (name: string) =>
    (
      await getPool().query<{ id: string }>(`INSERT INTO public.suppliers (user_id, company_id, name) VALUES ($1, $2, $3) RETURNING id::text`, [
        ownerId,
        companyId,
        name,
      ])
    ).rows[0]!.id
  return {
    ownerId,
    annaId,
    cillaId,
    companyId,
    alwaysId: await supplier('Konsult AB'),
    neverId: await supplier('Hyresvärden AB'),
    otherId: await supplier('Kontorsvaror AB'),
  }
}

const INSERT_INVOICE = `INSERT INTO public.supplier_invoices
   (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date,
    subtotal, vat_amount, total, remaining_amount, currency, total_sek, exchange_rate, is_credit_note, status)
 VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, $5, '2026-12-01', '2099-12-31', $6, $7, $8, $8, $9, NULL, $10, $11,
         CASE WHEN $11 THEN 'credited' ELSE 'registered' END)`

interface InvoiceFacts {
  supplierId: string
  total: number
  currency?: 'SEK' | 'EUR'
  exchangeRate?: number | null
  creditNote?: boolean
}

/** An unattested invoice Cilla registered (a credit note is never a payable: credited). */
async function registeredInvoice(w: World, facts: InvoiceFacts, db: Pick<PoolClient, 'query'> = getPool()): Promise<string> {
  const id = randomUUID()
  const total = facts.creditNote ? -facts.total : facts.total
  await db.query(INSERT_INVOICE, [
    id,
    w.cillaId,
    w.companyId,
    facts.supplierId,
    `F-${id.slice(0, 8)}`,
    total * 0.8,
    total * 0.2,
    total,
    facts.currency ?? 'SEK',
    facts.currency === 'EUR' ? (facts.exchangeRate ?? null) : null,
    facts.creditNote ?? false,
  ])
  return id
}

/** The policy as an owner saves it: Anna attests, from `threshold` kr, with the given rules per supplier. */
async function policy(w: World, threshold: number | null, rules: Record<string, SupplierAttestRule>): Promise<void> {
  await getPool().query(
    `INSERT INTO public.company_attest_policies (company_id, enabled, threshold_amount, mode, attesters, preparer_may_attest, updated_by, supplier_rules)
     VALUES ($1, true, $2, 'any', $3::uuid[], false, $4, $5::jsonb)`,
    [w.companyId, threshold, [w.annaId], w.ownerId, JSON.stringify(rules)],
  )
}

/** A deterministic sequence in [0, 1). */
function sequence(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

describe('the SQL ruling and invoiceNeedsAttest agree on the rule per supplier', () => {
  it('governs alike on generated cases: rule, threshold, amount, currency, credit note, method and policy on or off', async () => {
    const w = await seedWorld()
    const random = sequence(2851)
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!
    const mismatches: unknown[] = []
    const seen = new Set<string>()

    const client = await getClient()
    try {
      for (let i = 0; i < 160; i++) {
        await client.query('BEGIN')
        const method = pick(['accrual', 'accrual', 'accrual', 'cash'])
        await client.query(`UPDATE public.company_settings SET accounting_method = $2 WHERE company_id = $1`, [w.companyId, method])
        const rules: Record<string, SupplierAttestRule> = {}
        for (const id of [w.alwaysId, w.neverId, w.otherId]) {
          const rule = pick([null, 'always', 'never'] as const)
          if (rule) rules[id] = rule
        }
        const p: AttestPolicy = {
          enabled: random() < 0.85,
          threshold_amount: pick([null, 1000, 50000]),
          mode: 'any',
          attesters: [w.annaId],
          preparer_may_attest: false,
          two_step_from_sek: null,
          supplier_rules: rules,
          updated_by: null,
          updated_at: null,
        }
        await client.query(
          `INSERT INTO public.company_attest_policies (company_id, enabled, threshold_amount, mode, attesters, preparer_may_attest, updated_by, supplier_rules)
           VALUES ($1, $2, $3, 'any', $4::uuid[], false, $5, $6::jsonb)`,
          [w.companyId, p.enabled, p.threshold_amount, p.attesters, w.ownerId, JSON.stringify(rules)],
        )
        const supplierId = pick([w.alwaysId, w.neverId, w.otherId])
        const currency = pick(['SEK', 'SEK', 'EUR'] as const)
        const exchangeRate = currency === 'EUR' ? pick([null, 11.5]) : null
        const creditNote = random() < 0.15
        const total = pick([100, 999.99, 1000, 20000, 49999.99, 50000, 90000])
        const invoiceId = await registeredInvoice(w, { supplierId, total, currency, exchangeRate, creditNote }, client)

        const { rows } = await client.query<{ ruling: { kind: string } }>(`SELECT public.supplier_invoice_attest_ruling($1, $2, $3) AS ruling`, [
          w.companyId,
          invoiceId,
          w.annaId,
        ])
        const sqlGoverns = rows[0]!.ruling.kind !== 'unrestricted'
        const tsGoverns = invoiceNeedsAttest(p, method, {
          user_id: w.cillaId,
          supplier_id: supplierId,
          is_credit_note: creditNote,
          currency,
          total: creditNote ? -total : total,
          total_sek: null,
          exchange_rate: exchangeRate,
        })
        seen.add(`${rules[supplierId] ?? 'threshold'}:${tsGoverns}`)
        if (sqlGoverns !== tsGoverns) mismatches.push({ i, method, policy: p, supplierId, total, currency, exchangeRate, creditNote, sql: rows[0]!.ruling })
        await client.query('ROLLBACK')
      }
    } finally {
      client.release()
    }
    expect(mismatches).toEqual([])
    // Every rule was met both ways: the cases prove something.
    for (const outcome of ['always:true', 'never:false', 'threshold:true', 'threshold:false']) expect(seen).toContain(outcome)
  })
})

describe('attest_supplier_invoice under the rules per supplier', () => {
  it('attests a never supplier\'s large invoice in one click, and holds an always supplier\'s small one for an attester', async () => {
    const w = await seedWorld()
    await policy(w, 10000, { [w.alwaysId]: 'always', [w.neverId]: 'never' })
    const large = await registeredInvoice(w, { supplierId: w.neverId, total: 90000 })
    const small = await registeredInvoice(w, { supplierId: w.alwaysId, total: 100 })
    const smallOther = await registeredInvoice(w, { supplierId: w.otherId, total: 100 })

    // Never: no attest, the one click anyone who keeps the books gives (Cilla registered it).
    const never = await withUserContext(w.cillaId, async (client) =>
      (await client.query<{ r: Record<string, unknown> }>(`SELECT public.attest_supplier_invoice($1, $2) AS r`, [w.companyId, large])).rows[0]!.r,
    )
    expect(never).toMatchObject({ ok: true, approved: true, required: false })

    // Always: the registrant is no attester, and nothing is written.
    const refused = await withUserContext(w.cillaId, async (client) =>
      (await client.query<{ r: Record<string, unknown> }>(`SELECT public.attest_supplier_invoice($1, $2) AS r`, [w.companyId, small])).rows[0]!.r,
    )
    expect(refused).toMatchObject({ ok: false, code: 'ATTEST_NOT_ALLOWED', reason: 'not_attester' })
    const { rows: held } = await getPool().query<{ approved_at: Date | null }>(`SELECT approved_at FROM public.supplier_invoices WHERE id = $1`, [small])
    expect(held[0]!.approved_at).toBeNull()

    // Anna, the attester, attests it.
    const attested = await withUserContext(w.annaId, async (client) =>
      (await client.query<{ r: Record<string, unknown> }>(`SELECT public.attest_supplier_invoice($1, $2) AS r`, [w.companyId, small])).rows[0]!.r,
    )
    expect(attested).toMatchObject({ ok: true, approved: true, required: true })

    // A supplier without a rule follows the threshold, as before: a small invoice needs no attest.
    const below = await withUserContext(w.cillaId, async (client) =>
      (await client.query<{ r: Record<string, unknown> }>(`SELECT public.attest_supplier_invoice($1, $2) AS r`, [w.companyId, smallOther])).rows[0]!.r,
    )
    expect(below).toMatchObject({ ok: true, approved: true, required: false })
  })
})

describe('company_attest_policies.supplier_rules', () => {
  it('takes only supplier ids and always or never', async () => {
    const w = await seedWorld()
    await policy(w, null, {})
    for (const rules of [{ 'not-an-id': 'always' }, { [w.alwaysId]: 'sometimes' }, { [w.alwaysId]: true }, [w.alwaysId]]) {
      await expect(
        getPool().query(`UPDATE public.company_attest_policies SET supplier_rules = $2::jsonb WHERE company_id = $1`, [w.companyId, JSON.stringify(rules)]),
      ).rejects.toMatchObject({ code: '23514' })
    }
    await getPool().query(`UPDATE public.company_attest_policies SET supplier_rules = $2::jsonb WHERE company_id = $1`, [
      w.companyId,
      JSON.stringify({ [w.alwaysId]: 'always', [w.neverId]: 'never' }),
    ])
  })

  it('is saved with the policy: kept when left out, replaced when given, and logged', async () => {
    const w = await seedWorld()
    // withUserContext rolls back at the end: the owner's saves are read inside it.
    await withUserContext(w.ownerId, async (client) => {
      const rulesOf = async () =>
        (await client.query<{ supplier_rules: Record<string, string> }>(`SELECT supplier_rules FROM public.company_attest_policies WHERE company_id = $1`, [w.companyId]))
          .rows[0]!.supplier_rules
      const save = (threshold: number, rules: string | null) =>
        client.query(
          `SELECT public.save_company_attest_policy($1, true, $2, 'any', $3::uuid[], false, NULL, NULL, $4, NULL, NULL, $5::jsonb)`,
          [w.companyId, threshold, [w.annaId], w.ownerId, rules],
        )

      await save(10000, JSON.stringify({ [w.alwaysId]: 'always' }))
      expect(await rulesOf()).toEqual({ [w.alwaysId]: 'always' })

      // Left out (NULL), as code from before the migration calls it: kept.
      await client.query(`SELECT public.save_company_attest_policy($1, true, 20000, 'any', $2::uuid[], false, NULL, NULL, $3, NULL, NULL)`, [
        w.companyId,
        [w.annaId],
        w.ownerId,
      ])
      expect(await rulesOf()).toEqual({ [w.alwaysId]: 'always' })
      await save(20000, null)
      expect(await rulesOf()).toEqual({ [w.alwaysId]: 'always' })

      // Given: replaced, and the change is in the policy's audit.
      await save(20000, JSON.stringify({ [w.neverId]: 'never' }))
      expect(await rulesOf()).toEqual({ [w.neverId]: 'never' })
      const { rows: logged } = await client.query<{ old_rules: Record<string, string> | null; new_rules: Record<string, string> }>(
        `SELECT old_state->'supplier_rules' AS old_rules, new_state->'supplier_rules' AS new_rules
           FROM public.audit_log WHERE company_id = $1 AND table_name = 'company_attest_policies' AND action = 'UPDATE'
            AND old_state->'supplier_rules' IS DISTINCT FROM new_state->'supplier_rules'`,
        [w.companyId],
      )
      expect(logged).toEqual([{ old_rules: { [w.alwaysId]: 'always' }, new_rules: { [w.neverId]: 'never' } }])

      // A save that changes only the rules per supplier is a change the audit logs.
      const before = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.audit_log WHERE company_id = $1 AND table_name = 'company_attest_policies'`, [w.companyId])).rows[0]!.n
      await save(20000, '{}')
      const after = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.audit_log WHERE company_id = $1 AND table_name = 'company_attest_policies'`, [w.companyId])).rows[0]!.n
      expect(after).toBe(before + 1)
      expect(await rulesOf()).toEqual({})
    })
  })

  it('names only the company\'s own suppliers, whoever writes the row', async () => {
    const w = await seedWorld()
    const stranger = await seedCompany()
    const { rows: strangerRows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.suppliers (user_id, company_id, name) VALUES ($1, $2, 'Annans AB') RETURNING id::text`,
      [stranger.userId, stranger.companyId],
    )
    const strangerSupplierId = strangerRows[0]!.id
    await policy(w, null, { [w.alwaysId]: 'always' })

    // Through the save, as the owner: another company's supplier is refused.
    await expect(
      withUserContext(w.ownerId, (client) =>
        client.query(
          `SELECT public.save_company_attest_policy($1, true, 20000, 'any', $2::uuid[], false, NULL, NULL, $3, NULL, NULL, $4::jsonb)`,
          [w.companyId, [w.annaId], w.ownerId, JSON.stringify({ [w.alwaysId]: 'always', [strangerSupplierId]: 'never' })],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503' })
    // The owner's session updating the row itself: another company's supplier, or an id no supplier has.
    for (const id of [strangerSupplierId, randomUUID()]) {
      await expect(
        withUserContext(w.ownerId, (client) =>
          client.query(`UPDATE public.company_attest_policies SET supplier_rules = $2::jsonb WHERE company_id = $1`, [
            w.companyId,
            JSON.stringify({ [w.alwaysId]: 'always', [id]: 'never' }),
          ]),
        ),
      ).rejects.toMatchObject({ code: '23503' })
    }
    // A new policy row is held to the same.
    await expect(
      getPool().query(
        `INSERT INTO public.company_attest_policies (company_id, enabled, threshold_amount, mode, attesters, preparer_may_attest, updated_by, supplier_rules)
         VALUES ($1, false, NULL, 'any', '{}'::uuid[], false, $2, $3::jsonb)`,
        [stranger.companyId, stranger.userId, JSON.stringify({ [w.alwaysId]: 'always' })],
      ),
    ).rejects.toMatchObject({ code: '23503' })
    // Moved to another company the owner also owns, the row would name this company's supplier there.
    const second = await insertCompany({ createdBy: w.ownerId })
    await insertCompanyMember({ companyId: second, userId: w.ownerId, role: 'owner' })
    await expect(
      withUserContext(w.ownerId, (client) =>
        client.query(`UPDATE public.company_attest_policies SET company_id = $2 WHERE company_id = $1`, [w.companyId, second]),
      ),
    ).rejects.toMatchObject({ code: '23503' })

    const { rows } = await getPool().query<{ supplier_rules: Record<string, string> }>(`SELECT supplier_rules FROM public.company_attest_policies WHERE company_id = $1`, [
      w.companyId,
    ])
    expect(rows[0]!.supplier_rules).toEqual({ [w.alwaysId]: 'always' })
  })

  it('keeps a deleted supplier\'s rule until the rules change, and the change that drops it saves', async () => {
    const w = await seedWorld()
    await policy(w, null, { [w.alwaysId]: 'always', [w.otherId]: 'never' })
    // A supplier without invoices can be deleted: its rule stays behind, inert.
    await getPool().query(`DELETE FROM public.suppliers WHERE id = $1`, [w.otherId])
    const save = (client: PoolClient, rules: string | null) =>
      client.query(`SELECT public.save_company_attest_policy($1, true, 20000, 'any', $2::uuid[], false, NULL, NULL, $3, NULL, NULL, $4::jsonb)`, [
        w.companyId,
        [w.annaId],
        w.ownerId,
        rules,
      ])
    const rulesOf = async (client: PoolClient) =>
      (await client.query<{ supplier_rules: Record<string, string> }>(`SELECT supplier_rules FROM public.company_attest_policies WHERE company_id = $1`, [w.companyId]))
        .rows[0]!.supplier_rules

    // A change that still names it is refused.
    await expect(
      withUserContext(w.ownerId, (client) => save(client, JSON.stringify({ [w.alwaysId]: 'always', [w.otherId]: 'never', [w.neverId]: 'never' }))),
    ).rejects.toMatchObject({ code: '23503' })

    await withUserContext(w.ownerId, async (client) => {
      // Left out, as every save that does not change the rules: kept, the deleted supplier's too.
      await save(client, null)
      expect(await rulesOf(client)).toEqual({ [w.alwaysId]: 'always', [w.otherId]: 'never' })
      // The application's next change leaves it out (saveAttestPolicy): saved.
      await save(client, JSON.stringify({ [w.alwaysId]: 'always', [w.neverId]: 'never' }))
      expect(await rulesOf(client)).toEqual({ [w.alwaysId]: 'always', [w.neverId]: 'never' })
    })
  })

  it('is an owner\'s or admin\'s to save: a member meets the RLS policies and nothing changes', async () => {
    const w = await seedWorld()
    await policy(w, null, { [w.alwaysId]: 'always' })
    await expect(
      withUserContext(w.cillaId, (client) =>
        client.query(
          `SELECT public.save_company_attest_policy($1, true, 20000, 'any', $2::uuid[], false, NULL, NULL, $3, NULL, NULL, '{}'::jsonb)`,
          [w.companyId, [w.annaId], w.cillaId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' })
    const { rows } = await getPool().query<{ supplier_rules: Record<string, string> }>(`SELECT supplier_rules FROM public.company_attest_policies WHERE company_id = $1`, [
      w.companyId,
    ])
    expect(rows[0]!.supplier_rules).toEqual({ [w.alwaysId]: 'always' })
  })
})
