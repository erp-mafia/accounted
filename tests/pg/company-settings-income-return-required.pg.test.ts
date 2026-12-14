import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * 20261214112347_company_settings_income_return_required: an ideell
 * förening's answer whether it files an inkomstdeklaration (SFL 30 kap. 4 §).
 * Not answered (NULL) until the förening says so: no default. The owner
 * answers under the table's own policies, as the settings page does, and the
 * audit log keeps each answer for the behandlingshistorik.
 */

async function forening(): Promise<{ ownerId: string; companyId: string; settingsId: string }> {
  const ownerId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: ownerId, entityType: 'ideell_forening', name: 'Testföreningen' })
  await insertCompanyMember({ companyId, userId: ownerId, role: 'owner' })
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2) RETURNING id`,
    [ownerId, companyId],
  )
  return { ownerId, companyId, settingsId: rows[0]!.id }
}

describe('company_settings.income_return_required', () => {
  it('is not answered until the förening answers: no default', async () => {
    const { companyId } = await forening()
    const { rows } = await getPool().query<{ income_return_required: boolean | null }>(
      `SELECT income_return_required FROM public.company_settings WHERE company_id = $1`,
      [companyId],
    )
    expect(rows[0]!.income_return_required).toBeNull()
  })

  it("takes the owner's no, yes and withdrawal, each kept in the audit log", async () => {
    const { ownerId, companyId, settingsId } = await forening()

    // Asserted inside the session's transaction: withUserContext rolls back.
    const { seen, audited } = await withUserContext(ownerId, async (client) => {
      const answers: Array<boolean | null> = []
      for (const answer of [false, true, null]) {
        const res = await client.query<{ income_return_required: boolean | null }>(
          `UPDATE public.company_settings SET income_return_required = $2
            WHERE company_id = $1 RETURNING income_return_required`,
          [companyId, answer],
        )
        answers.push(res.rows[0]!.income_return_required)
      }
      await client.query('RESET ROLE')
      const audit = await client.query<{ new_answer: string | null }>(
        `SELECT new_state->>'income_return_required' AS new_answer FROM public.audit_log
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
