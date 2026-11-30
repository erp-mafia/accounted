/**
 * pg-real tests for 20261130160000_corporate_decisions_board_appointment.sql:
 * the decision kind CHECK takes val_ordforande_vd (the board's choice of
 * chair or VD, ABL 8:17 and 8:27), keeps every earlier kind, still refuses an
 * unknown one, and is validated.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool } from './setup'
import { seedCompany } from './fixtures'
import { DECISION_KINDS } from '@/lib/bolaget/meetings/types'

let company: { userId: string; companyId: string; fiscalPeriodId: string }
let meetingId: string

beforeAll(async () => {
  company = await seedCompany()
  meetingId = randomUUID()
  await getPool().query(
    `INSERT INTO public.corporate_meetings (id, company_id, kind, organ, meeting_date, created_by)
     VALUES ($1, $2, 'styrelsemote', 'styrelse', '2027-05-20', $3)`,
    [meetingId, company.companyId, company.userId],
  )
})

describe('corporate_decisions.kind', () => {
  it('stores a board decision electing the chair', async () => {
    const res = await getPool().query<{ kind: string }>(
      `INSERT INTO public.corporate_decisions (company_id, meeting_id, item_number, kind, title, payload)
       VALUES ($1, $2, 1, 'val_ordforande_vd', 'Val av ordförande', '{"name":"Bo Ek","role":"styrelseordforande"}'::jsonb)
       RETURNING kind`,
      [company.companyId, meetingId],
    )
    expect(res.rows[0]?.kind).toBe('val_ordforande_vd')
  })

  it('allows every kind the code knows and is validated', async () => {
    const res = await getPool().query<{ def: string; validated: boolean }>(
      `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated FROM pg_constraint
        WHERE conrelid = 'public.corporate_decisions'::regclass AND conname = 'corporate_decisions_kind_check'`,
    )
    expect(res.rows[0]?.validated).toBe(true)
    for (const kind of DECISION_KINDS) expect(res.rows[0]?.def).toContain(`'${kind}'`)
  })

  it('still refuses an unknown kind', async () => {
    await expect(getPool().query(
      `INSERT INTO public.corporate_decisions (company_id, meeting_id, item_number, kind, title) VALUES ($1, $2, 2, 'val_vd', 'VD')`,
      [company.companyId, meetingId],
    )).rejects.toMatchObject({ code: '23514' })
  })
})
