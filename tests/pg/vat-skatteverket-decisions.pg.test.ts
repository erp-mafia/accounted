/**
 * vat_skatteverket_decisions (migration 20261204130000): Skatteverket's beslut
 * per momsdeklaration period, kept when the Skatteverket connection reads
 * them. resolvePeriodDates starts a helårsmoms period after the periods
 * Skatteverket decided on their own, so a row is evidence: only the server
 * writes one, with the service role, after reading it from Skatteverket. A
 * browser session, even the owner's, reads its company's rows and writes
 * none; another company and anon see nothing. A period is YYYYMM, and one row
 * per company and period holds the newest read.
 */
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'

const UPSERT = `INSERT INTO public.vat_skatteverket_decisions (company_id, redovisningsperiod, summa_moms, decided_at, fetched_at)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (company_id, redovisningsperiod) DO UPDATE
    SET summa_moms = EXCLUDED.summa_moms, decided_at = EXCLUDED.decided_at, fetched_at = EXCLUDED.fetched_at`

describe('vat_skatteverket_decisions.pg: Skatteverket\'s beslut, written only by the server', () => {
  it('lets the service role keep a beslut and replace it with a newer read', async () => {
    const { companyId } = await seedCompany()

    await runAsServiceRole(async (service) => {
      await service.query(UPSERT, [companyId, '202511', -350, '2026-01-12T08:00:00Z', '2026-11-18T09:10:21Z'])
      await service.query(UPSERT, [companyId, '202511', -400, '2026-03-02T08:00:00Z', '2026-12-02T22:19:56Z'])
      await service.query(UPSERT, [companyId, '202509', null, null, '2026-12-02T22:19:57Z'])
    })

    const { rows } = await getPool().query<{ redovisningsperiod: string; summa_moms: string | null }>(
      `SELECT redovisningsperiod, summa_moms FROM public.vat_skatteverket_decisions
        WHERE company_id = $1 ORDER BY redovisningsperiod`,
      [companyId],
    )
    expect(rows).toEqual([
      { redovisningsperiod: '202509', summa_moms: null },
      { redovisningsperiod: '202511', summa_moms: '-400' },
    ])
  })

  it('gives a browser session, even the owner\'s, no INSERT, UPDATE or DELETE; members read their company\'s rows', async () => {
    const { userId, companyId } = await seedCompany()
    await setActiveCompany(userId, companyId)
    const member = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: member, role: 'member' })
    await setActiveCompany(member, companyId)
    await getPool().query(UPSERT, [companyId, '202509', -1000, null, '2026-12-02T22:19:57Z'])

    for (const actor of [userId, member]) {
      await withUserContext(actor, async (client) => {
        await expect(
          client.query(UPSERT, [companyId, '202511', -400, null, '2026-12-02T22:19:56Z']),
        ).rejects.toThrow(/permission denied/i)
      })
      await withUserContext(actor, async (client) => {
        await expect(
          client.query(`UPDATE public.vat_skatteverket_decisions SET summa_moms = 0 WHERE company_id = $1`, [companyId]),
        ).rejects.toThrow(/permission denied/i)
      })
      await withUserContext(actor, async (client) => {
        await expect(
          client.query(`DELETE FROM public.vat_skatteverket_decisions WHERE company_id = $1`, [companyId]),
        ).rejects.toThrow(/permission denied/i)
      })
      await withUserContext(actor, async (client) => {
        const read = await client.query<{ redovisningsperiod: string }>(
          `SELECT redovisningsperiod FROM public.vat_skatteverket_decisions WHERE company_id = $1`,
          [companyId],
        )
        expect(read.rows.map((r) => r.redovisningsperiod)).toEqual(['202509'])
      })
    }
  })

  it('hides a company\'s decisions from another company and from anon', async () => {
    const { companyId } = await seedCompany()
    await getPool().query(UPSERT, [companyId, '202509', -1000, null, '2026-12-02T22:19:57Z'])

    const outsider = await insertAuthUser()
    const outsiderCompany = await insertCompany({ createdBy: outsider })
    await insertCompanyMember({ companyId: outsiderCompany, userId: outsider, role: 'owner' })
    await setActiveCompany(outsider, outsiderCompany)
    await withUserContext(outsider, async (client) => {
      const read = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.vat_skatteverket_decisions WHERE company_id = $1`,
        [companyId],
      )
      expect(read.rows[0]!.n).toBe(0)
    })

    const anon = await getClient()
    try {
      await anon.query('BEGIN')
      await anon.query('SET LOCAL ROLE anon')
      await expect(anon.query(`SELECT 1 FROM public.vat_skatteverket_decisions`)).rejects.toThrow(/permission denied/i)
    } finally {
      await anon.query('ROLLBACK').catch(() => {})
      anon.release()
    }
  })

  it('takes a redovisningsperiod only as YYYYMM, and goes with its company', async () => {
    const { companyId } = await seedCompany()

    for (const period of ['2025-11', '20251', '202513', '202500', '182511', '2025111']) {
      await expect(
        getPool().query(UPSERT, [companyId, period, 0, null, '2026-12-02T22:19:56Z']),
      ).rejects.toThrow(/check constraint/i)
    }

    // A company's decisions are deleted with it (ON DELETE CASCADE).
    const fk = await getPool().query<{ confdeltype: string; target: string }>(
      `SELECT confdeltype, confrelid::regclass::text AS target FROM pg_constraint
        WHERE conrelid = 'public.vat_skatteverket_decisions'::regclass AND contype = 'f'`,
    )
    expect(fk.rows).toEqual([{ confdeltype: 'c', target: 'companies' }])
  })
})
