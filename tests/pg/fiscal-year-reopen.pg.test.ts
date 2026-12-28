import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompany,
  insertCompanyMember,
  insertFiscalPeriod,
  insertPostedJournalEntry,
  setActiveCompany,
} from './fixtures'

// The owner's reopen of a year closed with a year-end run in Accounted
// (migration 20261018120000, crm#1290): reopen_closed_fiscal_year is the gate
// and the state change, the engine then reverses the bokslut by storno and
// detaches closing_entry_id. Every step here runs as the authenticated owner,
// the role the app uses for both halves. An admin of the byrå that manages the
// company may do the same (migration 20261223190000).

const ORG = '5560125790'

interface Seed {
  ownerId: string
  companyId: string
  closedId: string
  nextId: string
  closingId: string
  ibId: string
  appropriationId: string
  versionId: string
  signatureId: string
}

function snapshot(reports: unknown[] = [], extra: Record<string, unknown> = {}) {
  return {
    orgNumber: ORG,
    financialReports: reports,
    financialReportsComplete: true,
    ...extra,
  }
}

async function setRegistry(companyId: string, value: unknown, fetchedAt: string | null = 'now') {
  await getPool().query(
    `UPDATE public.companies
        SET tic_snapshot = $2::jsonb,
            tic_snapshot_fetched_at = CASE WHEN $3::text = 'now' THEN now() ELSE $3::timestamptz END
      WHERE id = $1`,
    [companyId, value === null ? null : JSON.stringify(value), fetchedAt],
  )
}

/**
 * A company whose 2025 is closed with a bokslut, 2026 holds the IB and the
 * 2099 -> 2098 omföring, and an unsigned årsredovisning for 2025 waits for
 * one signature. Bolagsverket (TIC) has nothing registered.
 */
async function seed(): Promise<Seed> {
  const ownerId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: ownerId })
  await insertCompanyMember({ companyId, userId: ownerId, role: 'owner' })
  await setActiveCompany(ownerId, companyId)
  await getPool().query(`UPDATE public.companies SET org_number = $2 WHERE id = $1`, [companyId, ORG])
  await setRegistry(companyId, snapshot())

  const closedId = await insertFiscalPeriod({
    userId: ownerId, companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31',
  })
  const nextId = await insertFiscalPeriod({
    userId: ownerId, companyId, name: '2026', periodStart: '2026-01-01', periodEnd: '2026-12-31',
  })
  await getPool().query(`UPDATE public.fiscal_periods SET previous_period_id = $2 WHERE id = $1`, [nextId, closedId])

  const closingId = await insertPostedJournalEntry({
    userId: ownerId, companyId, fiscalPeriodId: closedId, entryDate: '2025-12-31',
    description: 'Årsbokslut 2025', sourceType: 'year_end', voucherNumber: 9001,
    lines: [
      { accountNumber: '3001', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: '2099', debitAmount: 0, creditAmount: 1000 },
    ],
  })
  await getPool().query(
    `UPDATE public.fiscal_periods
        SET closing_entry_id = $2, locked_at = now(), is_closed = true, closed_at = now()
      WHERE id = $1`,
    [closedId, closingId],
  )

  const ibId = await insertPostedJournalEntry({
    userId: ownerId, companyId, fiscalPeriodId: nextId, entryDate: '2026-01-01',
    description: 'Ingående balans 2026', sourceType: 'opening_balance', voucherNumber: 9001,
    lines: [
      { accountNumber: '1930', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: '2099', debitAmount: 0, creditAmount: 1000 },
    ],
  })
  await getPool().query(
    `UPDATE public.fiscal_periods
        SET opening_balance_entry_id = $2, opening_balances_set = true, continuity_verified = true
      WHERE id = $1`,
    [nextId, ibId],
  )
  const appropriationId = await insertPostedJournalEntry({
    userId: ownerId, companyId, fiscalPeriodId: nextId, entryDate: '2026-01-01',
    description: 'Omföring av föregående års resultat', sourceType: 'result_appropriation', voucherNumber: 9002,
    lines: [
      { accountNumber: '2099', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: '2098', debitAmount: 0, creditAmount: 1000 },
    ],
  })

  const versionId = randomUUID()
  await getPool().query(
    `INSERT INTO public.annual_report_versions
       (id, company_id, fiscal_period_id, user_id, version_number, schema_version, framework,
        status, report_data, content_hash, validation_summary, finalized_at, finalized_by)
     VALUES ($1, $2, $3, $4, 1, '1.0', 'k2', 'ready_for_signature', '{}'::jsonb, $5, '{}'::jsonb, now(), $4)`,
    [versionId, companyId, closedId, ownerId, 'a'.repeat(64)],
  )
  const signatureId = randomUUID()
  await getPool().query(
    `INSERT INTO public.arsredovisning_signature_requests
       (id, user_id, company_id, fiscal_period_id, role, signer_name, annual_report_version_id)
     VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson', $5)`,
    [signatureId, ownerId, companyId, closedId, versionId],
  )

  return { ownerId, companyId, closedId, nextId, closingId, ibId, appropriationId, versionId, signatureId }
}

type RpcResult = {
  ok: boolean
  code?: string
  eligible?: boolean
  blockers?: Array<{ code: string; date?: string; name?: string }>
  entries?: Array<{ id: string; kind: string }>
  annual_report?: { versions_to_supersede: number; pending_signatures: number }
  resumed?: boolean
}

async function eligibility(client: PoolClient, s: Seed): Promise<RpcResult> {
  const { rows } = await client.query<{ r: RpcResult }>(
    `SELECT public.get_fiscal_year_reopen_eligibility($1, $2) AS r`,
    [s.companyId, s.closedId],
  )
  return rows[0].r
}

async function reopen(
  client: PoolClient,
  s: Seed,
  name = '2025',
  confirmed = true,
): Promise<RpcResult> {
  const { rows } = await client.query<{ r: RpcResult }>(
    `SELECT public.reopen_closed_fiscal_year($1, $2, $3, $4) AS r`,
    [s.companyId, s.closedId, name, confirmed],
  )
  return rows[0].r
}

/**
 * A byrå, or a personal team, with one person in it. When it manages the
 * company the person's company role comes from the team role, by
 * sync_team_member_to_companies, as in the app.
 */
async function insertTeamPerson(params: {
  kind: 'byra' | 'personal'
  teamRole: 'owner' | 'admin' | 'member'
  managesCompanyId?: string
}): Promise<string> {
  const teamOwnerId = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(
    `INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Team', $2, $3)`,
    [teamId, teamOwnerId, params.kind],
  )
  if (params.managesCompanyId) {
    await getPool().query(`UPDATE public.companies SET team_id = $2 WHERE id = $1`, [params.managesCompanyId, teamId])
  }
  const userId = await insertAuthUser()
  await getPool().query(
    `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, $3)`,
    [teamId, userId, params.teamRole],
  )
  return userId
}

async function companyRole(companyId: string, userId: string): Promise<string | undefined> {
  const { rows } = await getPool().query<{ role: string }>(
    `SELECT role FROM public.company_members WHERE company_id = $1 AND user_id = $2`,
    [companyId, userId],
  )
  return rows[0]?.role
}

async function blockerCodes(s: Seed): Promise<string[]> {
  const result = await withUserContext(s.ownerId, (client) => eligibility(client, s))
  return (result.blockers ?? []).map((b) => b.code)
}

/** A storno of `originalId` posted as the session user, as reverseEntry does it. */
async function postStorno(
  client: PoolClient,
  s: Seed,
  originalId: string,
  periodId: string,
  date: string,
  userId = s.ownerId,
): Promise<string> {
  const stornoId = randomUUID()
  await client.query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
        entry_date, description, source_type, reverses_id, status)
     VALUES ($1, $2, $3, $4, 0, 'A', $5, 'Makulering', 'storno', $6, 'draft')`,
    [stornoId, userId, s.companyId, periodId, date, originalId],
  )
  await client.query(
    `INSERT INTO public.journal_entry_lines
       (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
     SELECT $1, account_number, credit_amount, debit_amount, sort_order
       FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
    [stornoId, originalId],
  )
  await client.query(`SELECT * FROM public.commit_journal_entry($1, $2)`, [s.companyId, stornoId])
  const marked = await client.query(
    `UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2
      WHERE id = $1 AND status = 'posted'`,
    [originalId, stornoId],
  )
  expect(marked.rowCount).toBe(1)
  return stornoId
}

describe('reopen_closed_fiscal_year: the owner reopens a year closed with a bokslut', () => {
  it('reopens, then the bokslut is reversed by storno and detached, all as the authenticated owner', async () => {
    const s = await seed()

    await withUserContext(s.ownerId, async (client) => {
      const preview = await eligibility(client, s)
      expect(preview).toMatchObject({ ok: true, eligible: true, blockers: [] })
      expect(preview.entries?.map((e) => e.kind)).toEqual(['result_appropriation', 'opening_balance', 'closing_entry'])
      expect(preview.annual_report).toMatchObject({ versions_to_supersede: 1, pending_signatures: 1 })

      // Closed: nothing can be booked in 2025 yet.
      await client.query('SAVEPOINT closed')
      await expect(postStorno(client, s, s.closingId, s.closedId, '2025-12-31')).rejects.toThrow()
      await client.query('ROLLBACK TO SAVEPOINT closed')

      const result = await reopen(client, s)
      expect(result).toMatchObject({ ok: true, resumed: false })

      const { rows: [period] } = await client.query(
        `SELECT is_closed, closed_at, locked_at, closing_entry_id FROM public.fiscal_periods WHERE id = $1`,
        [s.closedId],
      )
      expect(period).toMatchObject({ is_closed: false, closed_at: null, locked_at: null, closing_entry_id: s.closingId })

      const { rows: [version] } = await client.query(
        `SELECT status FROM public.annual_report_versions WHERE id = $1`, [s.versionId],
      )
      expect(version.status).toBe('superseded')
      const { rows: [next] } = await client.query(
        `SELECT continuity_verified FROM public.fiscal_periods WHERE id = $1`, [s.nextId],
      )
      expect(next.continuity_verified).toBeNull()

      const { rows: audit } = await client.query(
        `SELECT new_state FROM public.audit_log
          WHERE company_id = $1 AND table_name = 'fiscal_periods' AND record_id = $2
            AND description LIKE 'Fiscal year reopened by the owner%'`,
        [s.companyId, s.closedId],
      )
      expect(audit).toHaveLength(1)
      expect(audit[0].new_state).toMatchObject({
        confirmation: {
          confirmed_name: '2025',
          annual_report_not_signed_adopted_or_filed: true,
          confirmed_by: 'owner',
        },
        superseded_annual_report_version_ids: [s.versionId],
        voided_signature_request_ids: [s.signatureId],
      })

      // The closing entry stays attached until its storno is posted.
      await client.query('SAVEPOINT live')
      await expect(
        client.query(`UPDATE public.fiscal_periods SET closing_entry_id = NULL WHERE id = $1`, [s.closedId]),
      ).rejects.toThrow(/year-end closing is immutable/)
      await client.query('ROLLBACK TO SAVEPOINT live')

      // The engine's half, in the same order: omföring, IB, closing entry.
      await postStorno(client, s, s.appropriationId, s.nextId, '2026-01-01')
      await postStorno(client, s, s.ibId, s.nextId, '2026-01-01')
      await client.query(
        `UPDATE public.fiscal_periods SET opening_balances_set = false WHERE id = $1 AND opening_balance_entry_id = $2`,
        [s.nextId, s.ibId],
      )
      await client.query(
        `UPDATE public.fiscal_periods SET opening_balance_entry_id = NULL WHERE id = $1 AND opening_balance_entry_id = $2`,
        [s.nextId, s.ibId],
      )
      await postStorno(client, s, s.closingId, s.closedId, '2025-12-31')
      const detached = await client.query(
        `UPDATE public.fiscal_periods SET closing_entry_id = NULL WHERE id = $1 AND closing_entry_id = $2`,
        [s.closedId, s.closingId],
      )
      expect(detached.rowCount).toBe(1)

      // Nothing was deleted: the bokslut and its storno both stand.
      const { rows: closing } = await client.query(
        `SELECT status, reversed_by_id FROM public.journal_entries WHERE id = $1`, [s.closingId],
      )
      expect(closing[0].status).toBe('reversed')
      expect(closing[0].reversed_by_id).not.toBeNull()

      // And the year takes the missing booking.
      const correctionId = randomUUID()
      await client.query(
        `INSERT INTO public.journal_entries
           (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
            entry_date, description, source_type, status)
         VALUES ($1, $2, $3, $4, 0, 'A', '2025-06-30', 'Utdelning beslutad', 'manual', 'draft')`,
        [correctionId, s.ownerId, s.companyId, s.closedId],
      )
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         VALUES ($1, '2091', 500, 0), ($1, '2898', 0, 500)`,
        [correctionId],
      )
      const committed = await client.query<{ voucher_number: number }>(
        `SELECT * FROM public.commit_journal_entry($1, $2)`, [s.companyId, correctionId],
      )
      expect(committed.rows[0].voucher_number).toBeGreaterThan(0)
    })
  })

  it('resumes a reopen that stopped before the stornos', async () => {
    const s = await seed()
    await withUserContext(s.ownerId, async (client) => {
      expect(await reopen(client, s)).toMatchObject({ ok: true, resumed: false })
      const again = await reopen(client, s)
      expect(again).toMatchObject({ ok: true, resumed: true })
      expect((again.entries ?? []).map((e) => e.kind)).toEqual([
        'result_appropriation', 'opening_balance', 'closing_entry',
      ])
    })
  })

  it('lets an admin of the byrå that manages the company reopen, and says who confirmed', async () => {
    for (const teamRole of ['owner', 'admin'] as const) {
      const s = await seed()
      const userId = await insertTeamPerson({ kind: 'byra', teamRole, managesCompanyId: s.companyId })
      expect(await companyRole(s.companyId, userId)).toBe('admin')
      await setActiveCompany(userId, s.companyId)

      await withUserContext(userId, async (client) => {
        expect(await eligibility(client, s)).toMatchObject({ ok: true, eligible: true, blockers: [] })
        expect(await reopen(client, s)).toMatchObject({ ok: true, resumed: false })

        const { rows: audit } = await client.query(
          `SELECT user_id, description, new_state FROM public.audit_log
            WHERE company_id = $1 AND table_name = 'fiscal_periods' AND record_id = $2
              AND description LIKE 'Fiscal year reopened by %'`,
          [s.companyId, s.closedId],
        )
        expect(audit).toHaveLength(1)
        expect(audit[0].user_id).toBe(userId)
        expect(audit[0].description).toMatch(
          /^Fiscal year reopened by a byrå admin: 2025 \(2025-01-01 to 2025-12-31\)\. The byrå admin confirmed the årsredovisning/,
        )
        expect(audit[0].new_state).toMatchObject({ confirmation: { confirmed_by: 'byra_admin' } })

        // The engine's half works for the byrå admin as well.
        await postStorno(client, s, s.appropriationId, s.nextId, '2026-01-01', userId)
        await postStorno(client, s, s.ibId, s.nextId, '2026-01-01', userId)
        await client.query(
          `UPDATE public.fiscal_periods SET opening_balances_set = false WHERE id = $1 AND opening_balance_entry_id = $2`,
          [s.nextId, s.ibId],
        )
        await client.query(
          `UPDATE public.fiscal_periods SET opening_balance_entry_id = NULL WHERE id = $1 AND opening_balance_entry_id = $2`,
          [s.nextId, s.ibId],
        )
        await postStorno(client, s, s.closingId, s.closedId, '2025-12-31', userId)
        const detached = await client.query(
          `UPDATE public.fiscal_periods SET closing_entry_id = NULL WHERE id = $1 AND closing_entry_id = $2`,
          [s.closedId, s.closingId],
        )
        expect(detached.rowCount).toBe(1)
      })
    }
  })

  it('refuses a byrå member, a personal team and an admin of another byrå', async () => {
    const refused = async (s: Seed, userId: string) => {
      await setActiveCompany(userId, s.companyId)
      await withUserContext(userId, async (client) => {
        expect(await eligibility(client, s)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_FORBIDDEN' })
        expect(await reopen(client, s)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_FORBIDDEN' })
      })
    }

    const byraClient = await seed()
    const member = await insertTeamPerson({ kind: 'byra', teamRole: 'member', managesCompanyId: byraClient.companyId })
    expect(await companyRole(byraClient.companyId, member)).toBe('member')
    await refused(byraClient, member)

    // The same person made admin in this one company: still not an admin of the byrå.
    await getPool().query(
      `UPDATE public.company_members SET role = 'admin' WHERE company_id = $1 AND user_id = $2`,
      [byraClient.companyId, member],
    )
    expect(await companyRole(byraClient.companyId, member)).toBe('admin')
    await refused(byraClient, member)

    // A company admin whose byrå is not the one that manages the company.
    const otherByra = await insertTeamPerson({ kind: 'byra', teamRole: 'admin' })
    await insertCompanyMember({ companyId: byraClient.companyId, userId: otherByra, role: 'admin' })
    await refused(byraClient, otherByra)

    const personal = await seed()
    const teammate = await insertTeamPerson({ kind: 'personal', teamRole: 'admin', managesCompanyId: personal.companyId })
    expect(await companyRole(personal.companyId, teammate)).toBe('admin')
    await refused(personal, teammate)
  })

  it('keeps the gate and the answer to who may reopen inside the database', async () => {
    const { rows } = await getPool().query<{ fn: string; role: string; allowed: boolean }>(
      `SELECT f.fn, r.role, has_function_privilege(r.role, f.fn, 'EXECUTE') AS allowed
         FROM unnest(ARRAY[
                'public.fiscal_year_reopener(uuid, uuid)',
                'public.fiscal_year_reopen_snapshot(uuid, uuid)'
              ]) AS f(fn)
        CROSS JOIN unnest(ARRAY['anon', 'authenticated']) AS r(role)`,
    )
    expect(rows).toHaveLength(4)
    expect(rows.filter((row) => row.allowed)).toEqual([])
  })

  it('reaches no year of another company', async () => {
    const mine = await seed()
    const other = await seed()
    // The caller's own company named together with the other company's year.
    const mixed = { ...mine, closedId: other.closedId }
    await withUserContext(mine.ownerId, async (client) => {
      expect(await eligibility(client, other)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_FORBIDDEN' })
      expect(await reopen(client, other)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_FORBIDDEN' })
      expect(await eligibility(client, mixed)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_NOT_FOUND' })
      expect(await reopen(client, mixed)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_NOT_FOUND' })
    })
  })

  it('refuses every other company admin and member', async () => {
    const s = await seed()
    for (const role of ['admin', 'member'] as const) {
      const userId = await insertAuthUser()
      await insertCompanyMember({ companyId: s.companyId, userId, role })
      await setActiveCompany(userId, s.companyId)
      await withUserContext(userId, async (client) => {
        expect(await eligibility(client, s)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_FORBIDDEN' })
        expect(await reopen(client, s)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_FORBIDDEN' })
      })
    }
    const { rows } = await getPool().query<{ allowed: boolean }>(
      `SELECT has_function_privilege('anon', 'public.reopen_closed_fiscal_year(uuid, uuid, text, boolean, uuid)', 'EXECUTE') AS allowed`,
    )
    expect(rows[0].allowed).toBe(false)
  })

  it('requires the typed confirmation and changes nothing without it', async () => {
    const s = await seed()
    await withUserContext(s.ownerId, async (client) => {
      expect(await reopen(client, s, '2025', false)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_CONFIRMATION_REQUIRED' })
      expect(await reopen(client, s, '2024', true)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_CONFIRMATION_MISMATCH' })
      const { rows: [period] } = await client.query(
        `SELECT is_closed FROM public.fiscal_periods WHERE id = $1`, [s.closedId],
      )
      expect(period.is_closed).toBe(true)
    })
  })

  it('refuses a year klarmarkerad as closed in a previous system, and an open year', async () => {
    const s = await seed()
    const externalId = await insertFiscalPeriod({
      userId: s.ownerId, companyId: s.companyId, name: '2024', periodStart: '2024-01-01', periodEnd: '2024-12-31',
    })
    await getPool().query(
      `UPDATE public.fiscal_periods SET is_closed = true, closed_at = now(), locked_at = now(), closed_externally = true WHERE id = $1`,
      [externalId],
    )
    await withUserContext(s.ownerId, async (client) => {
      const external = await client.query<{ r: RpcResult }>(
        `SELECT public.get_fiscal_year_reopen_eligibility($1, $2) AS r`, [s.companyId, externalId],
      )
      expect(external.rows[0].r.blockers?.map((b) => b.code)).toContain('closed_externally')
      const open = await client.query<{ r: RpcResult }>(
        `SELECT public.get_fiscal_year_reopen_eligibility($1, $2) AS r`, [s.companyId, s.nextId],
      )
      expect(open.rows[0].r.blockers?.map((b) => b.code)).toContain('not_closed_with_bokslut')
    })
  })
})

describe('reopen_closed_fiscal_year: the årsredovisning and the books built on the year', () => {
  it('refuses once a signature is recorded', async () => {
    const s = await seed()
    await getPool().query(
      `UPDATE public.arsredovisning_signature_requests
          SET status = 'signed', signed_at = now(), signing_method = 'paper_original',
              evidence_reference = 'document:signed-original', evidence_recorded_at = now(),
              evidence_recorded_by = $2
        WHERE id = $1`,
      [s.signatureId, s.ownerId],
    )
    expect(await blockerCodes(s)).toContain('annual_report_signed')
  })

  it('refuses a filed version', async () => {
    const s = await seed()
    await getPool().query(
      `INSERT INTO public.annual_report_versions
         (company_id, fiscal_period_id, user_id, version_number, schema_version, framework,
          status, report_data, content_hash, validation_summary, finalized_at, finalized_by)
       VALUES ($1, $2, $3, 2, '1.0', 'k2', 'filed', '{}'::jsonb, $4, '{}'::jsonb, now(), $3)`,
      [s.companyId, s.closedId, s.ownerId, 'b'.repeat(64)],
    )
    expect(await blockerCodes(s)).toContain('annual_report_submitted')
  })

  it('refuses when a later year is closed', async () => {
    const s = await seed()
    await getPool().query(
      `UPDATE public.fiscal_periods SET locked_at = now(), is_closed = true, closed_at = now() WHERE id = $1`,
      [s.nextId],
    )
    expect(await blockerCodes(s)).toContain('later_year_closed')
  })

  it('refuses when the next year is locked, naming it', async () => {
    const s = await seed()
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [s.nextId])
    const result = await withUserContext(s.ownerId, (client) => eligibility(client, s))
    expect(result.blockers).toContainEqual({ code: 'next_year_locked', name: '2026' })
  })

  it('refuses when the company lock date covers the year end', async () => {
    const s = await seed()
    await getPool().query(
      `INSERT INTO public.company_settings (company_id, bookkeeping_locked_through) VALUES ($1, '2025-12-31')
       ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = EXCLUDED.bookkeeping_locked_through`,
      [s.companyId],
    )
    expect(await blockerCodes(s)).toContain('company_lock_date')
  })
})

/** An annual report in the registry's shape. */
const registered = (year: number, registrationDate: string | undefined = `${year + 1}-06-20T00:00:00`) => ({
  title: 'Årsredovisning',
  periodStart: `${year}-01-01T00:00:00`,
  periodEnd: `${year}-12-31T00:00:00`,
  registrationDate,
  isInterimReport: false,
})
/** One as a snapshot held it: a title and no date. */
const UNDATED = { title: 'Årsredovisning' }
const INTERIM_2025 = {
  title: 'Delårsrapport', periodStart: '2025-01-01T00:00:00', periodEnd: '2025-06-30T00:00:00',
  registrationDate: '2025-08-20T00:00:00', isInterimReport: true,
}
/** The registry's latest key figures, which carry their period in Unix seconds. */
const figuresTo = (date: string) => ({ financials: { periodEnd: Date.parse(date) / 1000 } })

describe('reopen_closed_fiscal_year: Bolagsverket, read from the TIC snapshot', () => {
  it('refuses when an annual report for the year (or a later one) is registered', async () => {
    const s = await seed()
    await setRegistry(s.companyId, snapshot([
      { title: 'Årsredovisning', periodStart: '2025-01-01T00:00:00', periodEnd: '2025-12-31T00:00:00', isInterimReport: false },
    ]))
    expect(await blockerCodes(s)).toContain('annual_report_registered')

    await setRegistry(s.companyId, snapshot([
      { title: 'Årsredovisning', periodStart: '2026-01-01T00:00:00', periodEnd: '2026-12-31T00:00:00', isInterimReport: false },
    ]))
    expect(await blockerCodes(s)).toContain('annual_report_registered')
  })

  it('does not count an earlier year or an interim report', async () => {
    const s = await seed()
    await setRegistry(s.companyId, snapshot([
      { title: 'Årsredovisning', periodStart: '2024-01-01T00:00:00', periodEnd: '2024-12-31T00:00:00', isInterimReport: false },
      { title: 'Delårsrapport', periodStart: '2025-01-01T00:00:00', periodEnd: '2025-12-31T00:00:00', isInterimReport: true },
    ]))
    expect(await blockerCodes(s)).toEqual([])
  })

  it.each<[string, unknown[]]>([
    ['below the dated ones', [registered(2024), registered(2023), UNDATED, UNDATED, UNDATED]],
    ['between two dated ones', [registered(2024), UNDATED, registered(2022), UNDATED]],
    ['below a report registered on the last day of the year', [registered(2024, '2025-12-31T00:00:00'), registered(2023), UNDATED]],
    ['below a year that is listed twice', [registered(2024), registered(2024), registered(2023), UNDATED]],
    ['below an interim report of the year', [INTERIM_2025, registered(2024), registered(2023), UNDATED]],
  ])('reopens the year when an undated report can only be an older one: %s', async (_label, reports) => {
    const s = await seed()
    await setRegistry(s.companyId, snapshot(reports, figuresTo('2024-12-31')))
    await withUserContext(s.ownerId, async (client) => {
      expect(await eligibility(client, s)).toMatchObject({ ok: true, eligible: true, blockers: [] })
      expect(await reopen(client, s)).toMatchObject({ ok: true, resumed: false })
      const { rows: [period] } = await client.query(
        `SELECT is_closed, locked_at FROM public.fiscal_periods WHERE id = $1`, [s.closedId],
      )
      expect(period).toEqual({ is_closed: false, locked_at: null })
    })
  })

  const OLD_FIGURES = figuresTo('2024-12-31')
  it.each<[string, unknown[], Record<string, unknown>]>([
    ['no report is dated', [UNDATED], OLD_FIGURES],
    ['listed above the year before', [UNDATED, registered(2024), registered(2023), UNDATED], OLD_FIGURES],
    ['the year before is not dated', [registered(2023), registered(2022), UNDATED], OLD_FIGURES],
    ['only an interim report ends the day before the year', [{ ...registered(2024), isInterimReport: true }, registered(2023), UNDATED], OLD_FIGURES],
    ['the year before was registered after the year had ended', [registered(2024, '2026-01-01T00:00:00'), UNDATED, registered(2023)], OLD_FIGURES],
    ['the year before has no registration date', [{ ...registered(2024), registrationDate: null }, registered(2023), UNDATED], OLD_FIGURES],
    ['the year before has a registration date that cannot be read', [registered(2024, 'okänt'), registered(2023), UNDATED], OLD_FIGURES],
    ['one dated year does not show which way the list runs', [registered(2024), registered(2024), UNDATED], OLD_FIGURES],
    ['the list runs oldest first', [registered(2023), registered(2024), UNDATED], OLD_FIGURES],
    ['the list runs both ways', [registered(2024), registered(2022), registered(2023), UNDATED], OLD_FIGURES],
    ['an interim report is out of order', [registered(2024), INTERIM_2025, registered(2023), UNDATED], OLD_FIGURES],
    ['the latest figures are from the year', [registered(2024), registered(2023), UNDATED], figuresTo('2025-12-31')],
    ['there are no figures', [registered(2024), registered(2023), UNDATED], { financials: null }],
    ['the figures have a period that cannot be read', [registered(2024), registered(2023), UNDATED], { financials: { periodEnd: '2024-12-31' } }],
    ['a period start and no end', [registered(2024), registered(2023), { ...UNDATED, periodStart: '2025-01-01T00:00:00' }], OLD_FIGURES],
    ['a registration date and no period', [registered(2024), registered(2023), { ...UNDATED, registrationDate: '2026-03-02T00:00:00' }], OLD_FIGURES],
    ['a registration date that cannot be read', [registered(2024), registered(2023), { ...UNDATED, registrationDate: '02/03/2026' }], OLD_FIGURES],
    ['an arrival date and no period', [registered(2024), registered(2023), { ...UNDATED, arrivalDate: '2026-03-02T00:00:00' }], OLD_FIGURES],
    ['a period end that cannot be read', [registered(2024), registered(2023), { ...UNDATED, periodEnd: 'okänt' }], OLD_FIGURES],
  ])('refuses, and opens nothing, when an undated report can be the year\'s own: %s', async (_label, reports, figures) => {
    const s = await seed()
    await setRegistry(s.companyId, snapshot(reports, figures))
    await withUserContext(s.ownerId, async (client) => {
      const blockers = [{ code: 'registry_unavailable' }]
      expect(await eligibility(client, s)).toMatchObject({ ok: true, eligible: false, blockers })
      expect(await reopen(client, s)).toEqual({ ok: false, code: 'FISCAL_YEAR_REOPEN_INELIGIBLE', blockers })
      const { rows: [period] } = await client.query(
        `SELECT is_closed, locked_at IS NOT NULL AS locked FROM public.fiscal_periods WHERE id = $1`, [s.closedId],
      )
      expect(period).toEqual({ is_closed: true, locked: true })
    })
  })

  const ENDS_INSIDE = {
    ...registered(2025, '2026-02-10T00:00:00'), periodStart: '2024-09-01T00:00:00', periodEnd: '2025-08-31T00:00:00',
  }
  it.each<[string, unknown[]]>([
    ['the year\'s own, beside undated ones', [registered(2025), registered(2024), UNDATED]],
    ['one that ends inside the year', [ENDS_INSIDE, registered(2024), registered(2023)]],
    ['one that ends inside the year, beside undated ones', [ENDS_INSIDE, registered(2024), registered(2023), UNDATED]],
  ])('refuses on a registered annual report: %s', async (_label, reports) => {
    const s = await seed()
    await setRegistry(s.companyId, snapshot(reports, OLD_FIGURES))
    expect(await blockerCodes(s)).toEqual(['annual_report_registered'])
  })

  it('fails closed when the registry state cannot be read with confidence', async () => {
    const cases: Array<[string, unknown, string | null]> = [
      ['no snapshot', null, null],
      ['stale snapshot', snapshot(), new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString()],
      ['reports list not known to be complete', snapshot([], { financialReportsComplete: false }), 'now'],
      ['snapshot without the completeness mark', { orgNumber: ORG, financialReports: [] }, 'now'],
      ['another org number', snapshot([], { orgNumber: '5561234567' }), 'now'],
      ['unreadable report date', snapshot([{ periodEnd: 'okänt', isInterimReport: false }]), 'now'],
    ]
    for (const [label, value, fetchedAt] of cases) {
      const s = await seed()
      await setRegistry(s.companyId, value, fetchedAt)
      expect(await blockerCodes(s), label).toContain('registry_unavailable')
    }
  })
})
