import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * 20261214120513_company_settings_vat_byraanstand: an enskild firma's
 * byråanstånd for its helårsmoms (SFL 36 kap. 6 §). None (NULL) until the
 * company states it; the owner sets it under the table's own policies, as
 * the settings page does, and the audit log keeps each change for the
 * behandlingshistorik.
 */

async function firma(): Promise<{ ownerId: string; companyId: string; settingsId: string }> {
  const ownerId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: ownerId, entityType: 'enskild_firma', name: 'Testfirman' })
  await insertCompanyMember({ companyId, userId: ownerId, role: 'owner' })
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2) RETURNING id`,
    [ownerId, companyId],
  )
  return { ownerId, companyId, settingsId: rows[0]!.id }
}

describe('company_settings.vat_byraanstand', () => {
  it('is not stated until the company states it: no default', async () => {
    const { companyId } = await firma()
    const { rows } = await getPool().query<{ vat_byraanstand: boolean | null }>(
      `SELECT vat_byraanstand FROM public.company_settings WHERE company_id = $1`,
      [companyId],
    )
    expect(rows[0]!.vat_byraanstand).toBeNull()
  })

  it("takes the owner's no, yes and withdrawal, each kept in the audit log", async () => {
    const { ownerId, companyId, settingsId } = await firma()

    // Asserted inside the session's transaction: withUserContext rolls back.
    const { seen, audited } = await withUserContext(ownerId, async (client) => {
      const answers: Array<boolean | null> = []
      for (const answer of [false, true, null]) {
        const res = await client.query<{ vat_byraanstand: boolean | null }>(
          `UPDATE public.company_settings SET vat_byraanstand = $2
            WHERE company_id = $1 RETURNING vat_byraanstand`,
          [companyId, answer],
        )
        answers.push(res.rows[0]!.vat_byraanstand)
      }
      await client.query('RESET ROLE')
      const audit = await client.query<{ new_answer: string | null }>(
        `SELECT new_state->>'vat_byraanstand' AS new_answer FROM public.audit_log
          WHERE table_name = 'company_settings' AND record_id = $1 AND action = 'UPDATE'`,
        [settingsId],
      )
      return { seen: answers, audited: audit.rows.map((row) => row.new_answer) }
    })

    expect(seen).toEqual([false, true, null])
    expect(audited).toHaveLength(3)
    expect(audited).toEqual(expect.arrayContaining(['false', 'true', null]))
  })
})
