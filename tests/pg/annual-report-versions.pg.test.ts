import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, withUserContext } from './setup'
import { insertAuthUser, insertFiscalPeriod, seedCompany } from './fixtures'

async function withCommittedRoleContext<T>(
  userId: string,
  role: 'authenticated' | 'service_role',
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role }),
    ])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
    await client.query(`SELECT set_config('request.jwt.claim.role', $1, true)`, [role])
    await client.query(`SET LOCAL ROLE ${role}`)
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

function reportData(fiscalPeriodId: string) {
  return {
    accounting_framework: 'k2',
    company: { name: 'Test AB', org_number: '556012-5790' },
    fiscal_period: {
      id: fiscalPeriodId,
      period_start: '2025-01-01',
      period_end: '2025-12-31',
    },
  }
}

async function createVersion(params: {
  companyId: string
  userId: string
  fiscalPeriodId: string
  hash?: string
  status?: 'draft' | 'ready_for_signature'
}) {
  let validationSummary: Record<string, unknown> = {
    stage: 'draft',
    ok: true,
    error_count: 0,
    warning_count: 0,
    issues: [],
  }
  if (params.status === 'ready_for_signature') {
    const profile = await getPool().query<{ signer_roster_confirmed_at: string }>(
      `INSERT INTO public.annual_report_profiles
         (company_id, fiscal_period_id, user_id, is_in_liquidation, signer_roster_confirmed_at)
       VALUES ($1, $2, $3, false, now())
       ON CONFLICT (company_id, fiscal_period_id) DO UPDATE
       SET signer_roster_confirmed_at = now()
       RETURNING signer_roster_confirmed_at::text`,
      [params.companyId, params.fiscalPeriodId, params.userId],
    )
    validationSummary = {
      stage: 'signing',
      ok: true,
      error_count: 0,
      warning_count: 0,
      issues: [],
      digital_filing_eligible: true,
      digital_issues: [],
      profile: {
        company_id: params.companyId,
        fiscal_period_id: params.fiscalPeriodId,
        signer_roster_confirmed_at: profile.rows[0].signer_roster_confirmed_at,
      },
      disclosures: {},
      eligibility: {},
    }
  }
  const rpcName =
    params.status === 'ready_for_signature'
      ? 'create_annual_report_version_with_signatures'
      : 'create_annual_report_version'
  return withCommittedRoleContext(
    params.userId,
    params.status === 'ready_for_signature' ? 'service_role' : 'authenticated',
    (client) =>
    client.query<{
      id: string
      version_number: number
      status: string
    }>(
      `SELECT id, version_number, status
       FROM public.${rpcName}(
         $1, $2, '1.0', 'k2', $3, $4::jsonb, $5::jsonb, $6, '2024-09-12',
         'k2-ab-risbs-2024-09-12', $7::jsonb, $8
       )`,
      [
        params.companyId,
        params.fiscalPeriodId,
        params.status ?? 'draft',
        JSON.stringify(reportData(params.fiscalPeriodId)),
        JSON.stringify({ entryPointId: 'k2-ab-risbs-2024-09-12' }),
        params.hash ?? 'a'.repeat(64),
        JSON.stringify(validationSummary),
        params.userId,
      ],
    ),
  )
}

async function waitForAdvisoryLock(
  pid: number,
  maxAttempts = 150,
  intervalMs = 20,
): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const result = await getPool().query<{ wait_event: string | null }>(
      `SELECT wait_event
       FROM pg_stat_activity
       WHERE pid = $1`,
      [pid],
    )
    if (result.rows[0]?.wait_event === 'advisory') return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(
    `Backend ${pid} did not wait for the annual-report advisory lock after ${maxAttempts * intervalMs}ms`,
  )
}

/** Every column of the slots a version has bound, in a stable order: what must never change. */
async function boundRows(versionId: string): Promise<unknown[]> {
  const result = await getPool().query<{ slot: unknown }>(
    `SELECT to_jsonb(request) AS slot
     FROM public.arsredovisning_signature_requests request
     WHERE request.annual_report_version_id = $1
     ORDER BY request.id`,
    [versionId],
  )
  return result.rows.map((row) => row.slot)
}

/** "Role: name" of each slot a version has bound. */
async function signersOfVersion(versionId: string): Promise<string[]> {
  const result = await getPool().query<{ signer: string }>(
    `SELECT role || ': ' || signer_name AS signer
     FROM public.arsredovisning_signature_requests
     WHERE annual_report_version_id = $1`,
    [versionId],
  )
  // Sorted here: the database's collation is not the test's.
  return result.rows.map((row) => row.signer).sort()
}

/** "Role: name" of the period's unbound pending slots: the roster the next lock binds. */
async function workingRoster(period: { companyId: string; fiscalPeriodId: string }): Promise<string[]> {
  const result = await getPool().query<{ signer: string }>(
    `SELECT role || ': ' || signer_name AS signer
     FROM public.arsredovisning_signature_requests
     WHERE company_id = $1 AND fiscal_period_id = $2
       AND annual_report_version_id IS NULL AND status = 'pending'`,
    [period.companyId, period.fiscalPeriodId],
  )
  return result.rows.map((row) => row.signer).sort()
}

/** The working roster's names in the order the roster is read: by created_at. */
async function rosterInOrder(period: { companyId: string; fiscalPeriodId: string }): Promise<string[]> {
  const result = await getPool().query<{ signer_name: string }>(
    `SELECT signer_name
     FROM public.arsredovisning_signature_requests
     WHERE company_id = $1 AND fiscal_period_id = $2
       AND annual_report_version_id IS NULL AND status = 'pending'
     ORDER BY created_at`,
    [period.companyId, period.fiscalPeriodId],
  )
  return result.rows.map((row) => row.signer_name)
}

/** The slot a version has bound for a person. */
async function boundSlotId(versionId: string, signerName: string): Promise<string> {
  const result = await getPool().query<{ id: string }>(
    `SELECT id FROM public.arsredovisning_signature_requests
     WHERE annual_report_version_id = $1 AND signer_name = $2`,
    [versionId, signerName],
  )
  return result.rows[0].id
}

/** Signers added one statement each: on the superuser pool (a seed), or as the owner through row-level security. */
async function seedRoster(
  period: { userId: string; companyId: string; fiscalPeriodId: string },
  signers: Array<[role: string, name: string]>,
  as: 'superuser' | 'authenticated' = 'superuser',
): Promise<void> {
  for (const [role, name] of signers) {
    const sql = `INSERT INTO public.arsredovisning_signature_requests
         (user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, $4, $5)`
    const values = [period.userId, period.companyId, period.fiscalPeriodId, role, name]
    if (as === 'superuser') await getPool().query(sql, values)
    else await withCommittedRoleContext(period.userId, 'authenticated', (client) => client.query(sql, values))
  }
}

/** remove_annual_report_signer as a door calls it (its preview for a dry run): the rows it answers, none when nothing is removed. */
async function removeSigner(
  period: { companyId: string; fiscalPeriodId: string },
  userId: string,
  signatureId: string,
  options: { dryRun?: boolean; role?: 'authenticated' | 'service_role'; actingAs?: string } = {},
): Promise<Array<{ role: string; signer_name: string }>> {
  const result = await withCommittedRoleContext(userId, options.role ?? 'authenticated', (client) =>
    options.dryRun
      ? client.query<{ role: string; signer_name: string }>(
          `SELECT role, signer_name FROM public.remove_annual_report_signer_preview($1, $2, $3)`,
          [period.companyId, period.fiscalPeriodId, signatureId],
        )
      : client.query<{ role: string; signer_name: string }>(
          `SELECT role, signer_name FROM public.remove_annual_report_signer($1, $2, $3, $4)`,
          [period.companyId, period.fiscalPeriodId, signatureId, options.actingAs ?? userId],
        ),
  )
  return result.rows
}

/** A write no trigger sees (session_replication_role = replica): data from before a rule, or a state a test needs. */
async function writeWithoutTriggers(sql: string, values: unknown[]): Promise<void> {
  const legacy = await getClient()
  try {
    await legacy.query('BEGIN')
    await legacy.query(`SET LOCAL session_replication_role = replica`)
    await legacy.query(sql, values)
    await legacy.query('COMMIT')
  } catch (error) {
    await legacy.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    legacy.release()
  }
}

/** The period's unbound pending slot of a person. */
async function unboundSlotOf(period: { companyId: string; fiscalPeriodId: string }, signerName: string): Promise<string> {
  const result = await getPool().query<{ id: string }>(
    `SELECT id FROM public.arsredovisning_signature_requests
     WHERE company_id = $1 AND fiscal_period_id = $2
       AND annual_report_version_id IS NULL AND status = 'pending' AND signer_name = $3`,
    [period.companyId, period.fiscalPeriodId, signerName],
  )
  return result.rows[0].id
}

describe('annual report profile and version enforcement', () => {
  it('isolates profiles by membership and rejects cross-company period links', async () => {
    const owner = await seedCompany()
    const strangerId = await insertAuthUser()
    const viewerId = await insertAuthUser()
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role)
       VALUES ($1, $2, 'viewer')`,
      [owner.companyId, viewerId],
    )
    const profileId = randomUUID()
    await getPool().query(
      `INSERT INTO public.annual_report_profiles
         (id, company_id, fiscal_period_id, user_id, is_public_limited_company)
       VALUES ($1, $2, $3, $4, false)`,
      [profileId, owner.companyId, owner.fiscalPeriodId, owner.userId],
    )

    const ownerView = await withUserContext(owner.userId, (client) =>
      client.query('SELECT id FROM public.annual_report_profiles WHERE id = $1', [profileId]),
    )
    expect(ownerView.rows).toHaveLength(1)
    const strangerView = await withUserContext(strangerId, (client) =>
      client.query('SELECT id FROM public.annual_report_profiles WHERE id = $1', [profileId]),
    )
    expect(strangerView.rows).toHaveLength(0)
    const viewerView = await withUserContext(viewerId, (client) =>
      client.query('SELECT id FROM public.annual_report_profiles WHERE id = $1', [profileId]),
    )
    expect(viewerView.rows).toHaveLength(1)
    await expect(
      withUserContext(viewerId, (client) =>
        client.query(
          `UPDATE public.annual_report_profiles
           SET is_public_limited_company = true
           WHERE id = $1`,
          [profileId],
        ),
      ),
    ).resolves.toMatchObject({ rowCount: 0 })

    const second = await seedCompany()
    await expect(
      getPool().query(
        `INSERT INTO public.annual_report_profiles
           (company_id, fiscal_period_id, user_id)
         VALUES ($1, $2, $3)`,
        [owner.companyId, second.fiscalPeriodId, owner.userId],
      ),
    ).rejects.toThrow(/does not belong to annual report company/i)
  })

  it('allocates sequential versions, deduplicates content, and finalizes a draft atomically', async () => {
    const owner = await seedCompany()
    const first = await createVersion(owner)
    expect(first.rows[0]).toMatchObject({ version_number: 1, status: 'draft' })

    const signatureId = randomUUID()
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (id, user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson')`,
      [signatureId, owner.userId, owner.companyId, owner.fiscalPeriodId],
    )

    const finalized = await createVersion({ ...owner, status: 'ready_for_signature' })
    expect(finalized.rows[0]).toMatchObject({
      id: first.rows[0].id,
      version_number: 1,
      status: 'ready_for_signature',
    })
    const boundSignature = await getPool().query(
      `SELECT annual_report_version_id
       FROM public.arsredovisning_signature_requests
       WHERE id = $1`,
      [signatureId],
    )
    expect(boundSignature.rows[0].annual_report_version_id).toBe(first.rows[0].id)

    const second = await createVersion({ ...owner, hash: 'b'.repeat(64) })
    expect(second.rows[0]).toMatchObject({ version_number: 2, status: 'draft' })
  })

  it('does not finalize a version without a signer roster', async () => {
    const owner = await seedCompany()
    await expect(
      createVersion({ ...owner, status: 'ready_for_signature' }),
    ).rejects.toThrow(/requires at least one signer slot/i)
  })

  it('keeps finalization behind the trusted service boundary and rejects forged validation', async () => {
    const owner = await seedCompany()
    await expect(
      withUserContext(owner.userId, (client) =>
        client.query(
          `SELECT * FROM public.create_annual_report_version_with_signatures(
             $1, $2, '1.0', 'k2', 'ready_for_signature', $3::jsonb, $4::jsonb,
             $5, '2024-09-12', 'k2-ab-risbs-2024-09-12', $6::jsonb, $7
           )`,
          [
            owner.companyId,
            owner.fiscalPeriodId,
            JSON.stringify(reportData(owner.fiscalPeriodId)),
            JSON.stringify({ entryPointId: 'k2-ab-risbs-2024-09-12' }),
            'd'.repeat(64),
            JSON.stringify({ ok: true, issues: [] }),
            owner.userId,
          ],
        ),
      ),
    ).rejects.toThrow(/permission denied|trusted application service/i)

    await expect(
      withCommittedRoleContext(owner.userId, 'service_role', (client) =>
        client.query(
          `SELECT * FROM public.create_annual_report_version_with_signatures(
             $1, $2, '1.0', 'k2', 'ready_for_signature', $3::jsonb, $4::jsonb,
             $5, '2024-09-12', 'k2-ab-risbs-2024-09-12', $6::jsonb, $7
           )`,
          [
            owner.companyId,
            owner.fiscalPeriodId,
            JSON.stringify(reportData(owner.fiscalPeriodId)),
            JSON.stringify({ entryPointId: 'k2-ab-risbs-2024-09-12' }),
            'e'.repeat(64),
            JSON.stringify({ ok: true, issues: [] }),
            owner.userId,
          ],
        ),
      ),
    ).rejects.toThrow(/complete server validation snapshot/i)
  })

  it('keeps signature evidence transitions behind the trusted service boundary', async () => {
    const owner = await seedCompany()
    const signatureId = randomUUID()

    const directInsert = await withUserContext(owner.userId, (client) =>
      client.query(
        `INSERT INTO public.arsredovisning_signature_requests
           (id, user_id, company_id, fiscal_period_id, role, signer_name)
         VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson')
         RETURNING id`,
        [signatureId, owner.userId, owner.companyId, owner.fiscalPeriodId],
      ),
    )
    expect(directInsert.rowCount).toBe(1)
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (id, user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson')`,
      [signatureId, owner.userId, owner.companyId, owner.fiscalPeriodId],
    )
    const version = await createVersion({ ...owner, status: 'ready_for_signature' })

    const directUpdate = await withUserContext(owner.userId, (client) =>
      client.query(
        `UPDATE public.arsredovisning_signature_requests
         SET status = 'signed', signed_at = now(),
             signing_method = 'paper_original', evidence_reference = 'archive:A-1',
             evidence_recorded_by = $2, evidence_recorded_at = now()
         WHERE id = $1
         RETURNING id`,
        [signatureId, owner.userId],
      ),
    )
    expect(directUpdate.rowCount).toBe(0)

    const directDelete = await withUserContext(owner.userId, (client) =>
      client.query(
        `DELETE FROM public.arsredovisning_signature_requests
         WHERE id = $1
         RETURNING id`,
        [signatureId],
      ),
    )
    expect(directDelete.rowCount).toBe(0)

    await expect(
      withUserContext(owner.userId, (client) =>
        client.query(
          `INSERT INTO public.arsredovisning_signature_requests
             (user_id, company_id, fiscal_period_id, role, signer_name, status,
              annual_report_version_id, signed_at, signing_method, evidence_reference,
              evidence_recorded_by, evidence_recorded_at)
           VALUES ($1, $2, $3, 'VD', 'Erik Eriksson', 'signed', $4, now(),
                   'paper_original', 'archive:A-2', $1, now())`,
          [owner.userId, owner.companyId, owner.fiscalPeriodId, version.rows[0].id],
        ),
      ),
    ).rejects.toThrow(/row-level security policy/i)
  })

  it('limits authenticated roster edits to blank pending unbound inserts and deletes', async () => {
    const owner = await seedCompany()
    const signatureId = randomUUID()

    const inserted = await withCommittedRoleContext(owner.userId, 'authenticated', (client) =>
      client.query(
        `INSERT INTO public.arsredovisning_signature_requests
           (id, user_id, company_id, fiscal_period_id, role, signer_name)
         VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson')
         RETURNING id`,
        [signatureId, owner.userId, owner.companyId, owner.fiscalPeriodId],
      ),
    )
    expect(inserted.rowCount).toBe(1)

    await expect(
      withUserContext(owner.userId, (client) =>
        client.query(
          `INSERT INTO public.arsredovisning_signature_requests
             (user_id, company_id, fiscal_period_id, role, signer_name, evidence_reference)
           VALUES ($1, $2, $3, 'VD', 'Erik Eriksson', 'archive:A-2')`,
          [owner.userId, owner.companyId, owner.fiscalPeriodId],
        ),
      ),
    ).rejects.toThrow(/row-level security policy/i)

    const updated = await withUserContext(owner.userId, (client) =>
      client.query(
        `UPDATE public.arsredovisning_signature_requests
         SET signer_name = 'Changed signer'
         WHERE id = $1
         RETURNING id`,
        [signatureId],
      ),
    )
    expect(updated.rowCount).toBe(0)

    const deleted = await withCommittedRoleContext(owner.userId, 'authenticated', (client) =>
      client.query(
        `DELETE FROM public.arsredovisning_signature_requests
         WHERE id = $1
         RETURNING id`,
        [signatureId],
      ),
    )
    expect(deleted.rowCount).toBe(1)
  })

  it('invalidates representative confirmation when the draft signer roster changes', async () => {
    const owner = await seedCompany()
    await getPool().query(
      `INSERT INTO public.annual_report_profiles
         (company_id, fiscal_period_id, user_id, signer_roster_confirmed_at)
       VALUES ($1, $2, $3, now())`,
      [owner.companyId, owner.fiscalPeriodId, owner.userId],
    )
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, 'Styrelseledamot', 'Anna Andersson')`,
      [owner.userId, owner.companyId, owner.fiscalPeriodId],
    )
    const profile = await getPool().query<{ signer_roster_confirmed_at: string | null }>(
      `SELECT signer_roster_confirmed_at::text
       FROM public.annual_report_profiles
       WHERE company_id = $1 AND fiscal_period_id = $2`,
      [owner.companyId, owner.fiscalPeriodId],
    )
    expect(profile.rows[0].signer_roster_confirmed_at).toBeNull()
  })

  it('does not allow callers to bypass signer preparation with the draft RPC', async () => {
    const owner = await seedCompany()
    await expect(
      withUserContext(owner.userId, (client) =>
        client.query(
          `SELECT * FROM public.create_annual_report_version(
             $1, $2, '1.0', 'k2', 'ready_for_signature', $3::jsonb, $4::jsonb,
             $5, '2024-09-12', 'k2-ab-risbs-2024-09-12', $6::jsonb, $7
           )`,
          [
            owner.companyId,
            owner.fiscalPeriodId,
            JSON.stringify(reportData(owner.fiscalPeriodId)),
            JSON.stringify({ entryPointId: 'k2-ab-risbs-2024-09-12' }),
            'c'.repeat(64),
            JSON.stringify({ ok: true, issues: [] }),
            owner.userId,
          ],
        ),
      ),
    ).rejects.toThrow(/only permits draft status/i)
  })

  it('requires ready_for_signature status at the trusted finalization boundary', async () => {
    const owner = await seedCompany()

    await expect(
      withCommittedRoleContext(owner.userId, 'service_role', (client) =>
        client.query(
          `SELECT * FROM public.create_annual_report_version_with_signatures(
             $1, $2, '1.0', 'k2', 'draft', $3::jsonb, $4::jsonb,
             $5, '2024-09-12', 'k2-ab-risbs-2024-09-12', $6::jsonb, $7
           )`,
          [
            owner.companyId,
            owner.fiscalPeriodId,
            JSON.stringify(reportData(owner.fiscalPeriodId)),
            JSON.stringify({ entryPointId: 'k2-ab-risbs-2024-09-12' }),
            'f'.repeat(64),
            JSON.stringify({}),
            owner.userId,
          ],
        ),
      ),
    ).rejects.toThrow(/requires ready_for_signature status/i)
  })

  it('keeps version content immutable and blocks member deletion', async () => {
    const owner = await seedCompany()
    const version = await createVersion(owner)

    await expect(
      withUserContext(owner.userId, (client) =>
        client.query(
          `UPDATE public.annual_report_versions
           SET report_data = '{"changed":true}'::jsonb
           WHERE id = $1`,
          [version.rows[0].id],
        ),
      ),
    ).rejects.toThrow(/content is immutable/i)

    const deleted = await withUserContext(owner.userId, (client) =>
      client.query('DELETE FROM public.annual_report_versions WHERE id = $1 RETURNING id', [
        version.rows[0].id,
      ]),
    )
    expect(deleted.rowCount).toBe(0)
    await expect(
      getPool().query('DELETE FROM public.annual_report_versions WHERE id = $1', [
        version.rows[0].id,
      ]),
    ).rejects.toThrow(/retained as immutable accounting information/i)
    await expect(
      getPool().query('DELETE FROM public.fiscal_periods WHERE id = $1', [
        owner.fiscalPeriodId,
      ]),
    ).rejects.toThrow()
  })

  // The Bolagsverket first-filing notice takes a version's framework only
  // once finalized_at is set (first-filing-notice.ts): a member can neither
  // write a locked version nor lock a draft of their own.
  it('lets no member write a locked version or set finalized_at on a draft', async () => {
    const owner = await seedCompany()
    await expect(
      withUserContext(owner.userId, (client) =>
        client.query(
          `INSERT INTO public.annual_report_versions
             (company_id, fiscal_period_id, user_id, version_number, schema_version, framework, status,
              report_data, content_hash, taxonomy_version, entry_point, finalized_at, finalized_by)
           VALUES ($1, $2, $3, 1, '1.0', 'k3', 'ready_for_signature', '{}'::jsonb, $4,
                   '2021-10-31', 'k3-ab-risbs-2021-10-31', now(), $3)`,
          [owner.companyId, owner.fiscalPeriodId, owner.userId, 'f'.repeat(64)],
        ),
      ),
    ).rejects.toThrow(/row-level security/i)

    const draft = await createVersion(owner)
    for (const set of [
      `finalized_at = now()`,
      `status = 'ready_for_signature', finalized_at = now(), finalized_by = auth.uid()`,
      `status = 'signed', finalized_at = now()`,
    ]) {
      await expect(
        withUserContext(owner.userId, (client) =>
          client.query(`UPDATE public.annual_report_versions SET ${set} WHERE id = $1`, [draft.rows[0].id]),
        ),
      ).rejects.toThrow()
    }
    const after = await getPool().query<{ status: string; finalized_at: string | null }>(
      `SELECT status, finalized_at FROM public.annual_report_versions WHERE id = $1`,
      [draft.rows[0].id],
    )
    expect(after.rows[0]).toEqual({ status: 'draft', finalized_at: null })
  })

  it('requires version-bound signature evidence and freezes signed rows', async () => {
    const owner = await seedCompany()
    const signatureId = randomUUID()
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (id, user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson')`,
      [signatureId, owner.userId, owner.companyId, owner.fiscalPeriodId],
    )
    const version = await createVersion({ ...owner, status: 'ready_for_signature' })

    await expect(
      getPool().query(
        `UPDATE public.annual_report_versions
         SET status = 'signed'
         WHERE id = $1`,
        [version.rows[0].id],
      ),
    ).rejects.toThrow(/before every locked signer has signed/i)

    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_signature_requests
         SET status = 'signed', signed_at = now(), annual_report_version_id = $2
         WHERE id = $1`,
        [signatureId, version.rows[0].id],
      ),
    ).rejects.toThrow(/signature_evidence_consistency|check constraint/i)

    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_signature_requests
         SET status = 'signed', signed_at = now() - interval '1 day',
             signing_method = 'paper_original', evidence_reference = 'archive:A-1',
             evidence_recorded_by = $2, evidence_recorded_at = now()
         WHERE id = $1`,
        [signatureId, owner.userId],
      ),
    ).rejects.toThrow(/signature date must be between version finalization and today/i)

    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_signature_requests
         SET status = 'signed', signed_at = now() + interval '1 day',
             signing_method = 'paper_original', evidence_reference = 'archive:A-1',
             evidence_recorded_by = $2, evidence_recorded_at = now()
         WHERE id = $1`,
        [signatureId, owner.userId],
      ),
    ).rejects.toThrow(/signature date must be between version finalization and today/i)

    await getPool().query(
      `UPDATE public.arsredovisning_signature_requests
       SET status = 'signed', signed_at = now(), annual_report_version_id = $2,
           signing_method = 'paper_original', evidence_reference = 'archive:A-1',
           evidence_recorded_by = $3, evidence_recorded_at = now()
       WHERE id = $1`,
      [signatureId, version.rows[0].id, owner.userId],
    )
    const signedVersion = await getPool().query(
      'SELECT status FROM public.annual_report_versions WHERE id = $1',
      [version.rows[0].id],
    )
    expect(signedVersion.rows[0].status).toBe('signed')
    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_signature_requests
         SET evidence_reference = 'changed' WHERE id = $1`,
        [signatureId],
      ),
    ).rejects.toThrow(/cannot modify a signed signature request/i)
  })

  it('rejects signature evidence after the linked version stops accepting signatures', async () => {
    const owner = await seedCompany()
    const signatureId = randomUUID()
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (id, user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson')`,
      [signatureId, owner.userId, owner.companyId, owner.fiscalPeriodId],
    )
    const version = await createVersion({ ...owner, status: 'ready_for_signature' })
    await getPool().query(
      `UPDATE public.annual_report_versions
       SET status = 'superseded'
       WHERE id = $1`,
      [version.rows[0].id],
    )

    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_signature_requests
         SET status = 'signed', signed_at = now(),
             signing_method = 'paper_original', evidence_reference = 'archive:A-1',
             evidence_recorded_by = $2, evidence_recorded_at = now()
         WHERE id = $1`,
        [signatureId, owner.userId],
      ),
    ).rejects.toThrow(/annual report version is not ready for signature evidence/i)
  })

  it('supersedes an older signed version when a corrected version is locked', async () => {
    const owner = await seedCompany()
    const signatureId = randomUUID()
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (id, user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson')`,
      [signatureId, owner.userId, owner.companyId, owner.fiscalPeriodId],
    )
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    await getPool().query(
      `UPDATE public.arsredovisning_signature_requests
       SET status = 'signed', signed_at = now(),
           signing_method = 'paper_original', evidence_reference = 'archive:A-1',
           evidence_recorded_by = $2, evidence_recorded_at = now()
       WHERE id = $1`,
      [signatureId, owner.userId],
    )

    const correction = await createVersion({
      ...owner,
      hash: 'b'.repeat(64),
      status: 'ready_for_signature',
    })
    expect(correction.rows[0]).toMatchObject({ version_number: 2, status: 'ready_for_signature' })

    const previous = await getPool().query(
      'SELECT status FROM public.annual_report_versions WHERE id = $1',
      [first.rows[0].id],
    )
    expect(previous.rows[0].status).toBe('superseded')
  })

  // A draft saved between two locks is the newest row of the period, so the
  // new version's supersedes_version_id names the draft, not the locked one.
  it.each(['ready_for_signature', 'signed'] as const)(
    'supersedes a %s version when a draft was saved between two locks',
    async (firstStatus) => {
      const owner = await seedCompany()
      const signatureId = randomUUID()
      await getPool().query(
        `INSERT INTO public.arsredovisning_signature_requests
           (id, user_id, company_id, fiscal_period_id, role, signer_name)
         VALUES ($1, $2, $3, $4, 'Styrelseledamot', 'Anna Andersson')`,
        [signatureId, owner.userId, owner.companyId, owner.fiscalPeriodId],
      )
      const first = await createVersion({ ...owner, status: 'ready_for_signature' })
      if (firstStatus === 'signed') {
        await getPool().query(
          `UPDATE public.arsredovisning_signature_requests
           SET status = 'signed', signed_at = now(),
               signing_method = 'paper_original', evidence_reference = 'archive:A-1',
               evidence_recorded_by = $2, evidence_recorded_at = now()
           WHERE id = $1`,
          [signatureId, owner.userId],
        )
      }
      const versionsOfPeriod = async () =>
        (
          await getPool().query<{ id: string; version_number: number; status: string }>(
            `SELECT id, version_number, status
             FROM public.annual_report_versions
             WHERE company_id = $1 AND fiscal_period_id = $2
             ORDER BY version_number`,
            [owner.companyId, owner.fiscalPeriodId],
          )
        ).rows
      expect(await versionsOfPeriod()).toEqual([
        { id: first.rows[0].id, version_number: 1, status: firstStatus },
      ])

      const draft = await createVersion({ ...owner, hash: 'b'.repeat(64) })
      expect(draft.rows[0]).toMatchObject({ version_number: 2, status: 'draft' })

      const relocked = await createVersion({
        ...owner,
        hash: 'c'.repeat(64),
        status: 'ready_for_signature',
      })
      expect(relocked.rows[0]).toMatchObject({ version_number: 3, status: 'ready_for_signature' })

      expect(await versionsOfPeriod()).toEqual([
        { id: first.rows[0].id, version_number: 1, status: 'superseded' },
        { id: draft.rows[0].id, version_number: 2, status: 'draft' },
        { id: relocked.rows[0].id, version_number: 3, status: 'ready_for_signature' },
      ])
    },
  )

  it('leaves versions filed or registered at Bolagsverket, and other years and companies, as they are when it supersedes', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [['Styrelseledamot', 'Anna Andersson']])
    const filed = await createVersion({ ...owner, status: 'ready_for_signature' })
    // The states only: the filing itself is not what is tested here.
    await writeWithoutTriggers(`UPDATE public.annual_report_versions SET status = 'filed' WHERE id = $1`, [
      filed.rows[0].id,
    ])
    const registered = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    await writeWithoutTriggers(`UPDATE public.annual_report_versions SET status = 'registered' WHERE id = $1`, [
      registered.rows[0].id,
    ])

    // Another fiscal year of the same company, its version signed.
    const otherYear = {
      ...owner,
      fiscalPeriodId: await insertFiscalPeriod({
        userId: owner.userId,
        companyId: owner.companyId,
        name: '2025',
        periodStart: '2025-01-01',
        periodEnd: '2025-12-31',
      }),
    }
    await seedRoster(otherYear, [['Styrelseledamot', 'Anna Andersson']])
    const otherYearVersion = await createVersion({ ...otherYear, status: 'ready_for_signature' })
    await getPool().query(
      `UPDATE public.arsredovisning_signature_requests
       SET status = 'signed', signed_at = now(),
           signing_method = 'paper_original', evidence_reference = 'archive:A-1',
           evidence_recorded_by = $2, evidence_recorded_at = now()
       WHERE annual_report_version_id = $1`,
      [otherYearVersion.rows[0].id, owner.userId],
    )
    // Another company, its version out for signature.
    const otherCompany = await seedCompany()
    await seedRoster(otherCompany, [['Styrelseledamot', 'Bo Berg']])
    const otherCompanyVersion = await createVersion({ ...otherCompany, status: 'ready_for_signature' })

    const statuses = async () => {
      const result = await getPool().query<{ id: string; status: string }>(
        `SELECT id, status FROM public.annual_report_versions WHERE id = ANY($1::uuid[])`,
        [[filed.rows[0].id, registered.rows[0].id, otherYearVersion.rows[0].id, otherCompanyVersion.rows[0].id]],
      )
      return Object.fromEntries(result.rows.map((row) => [row.id, row.status]))
    }
    const before = {
      [filed.rows[0].id]: 'filed',
      [registered.rows[0].id]: 'registered',
      [otherYearVersion.rows[0].id]: 'signed',
      [otherCompanyVersion.rows[0].id]: 'ready_for_signature',
    }
    expect(await statuses()).toEqual(before)

    const relocked = await createVersion({ ...owner, hash: 'c'.repeat(64), status: 'ready_for_signature' })
    expect(relocked.rows[0]).toMatchObject({ version_number: 3, status: 'ready_for_signature' })
    expect(await statuses()).toEqual(before)
  })

  it('keeps the signer slots of a version when the same content is locked again (PH 186)', async () => {
    const owner = await seedCompany()
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, 'Styrelseledamot', 'Anna Andersson'),
              ($1, $2, $3, 'VD', 'Erik Eriksson')`,
      [owner.userId, owner.companyId, owner.fiscalPeriodId],
    )
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    // An owner reopen supersedes the locked version; its pending slots stay with it.
    await getPool().query(
      `UPDATE public.annual_report_versions SET status = 'superseded' WHERE id = $1`,
      [first.rows[0].id],
    )
    const slotsOf = async (versionId: string) =>
      (
        await getPool().query<{ role: string; signer_name: string; status: string }>(
          `SELECT role, signer_name, status
           FROM public.arsredovisning_signature_requests
           WHERE annual_report_version_id = $1
           ORDER BY role`,
          [versionId],
        )
      ).rows
    const roster = [
      { role: 'Styrelseledamot', signer_name: 'Anna Andersson', status: 'pending' },
      { role: 'VD', signer_name: 'Erik Eriksson', status: 'pending' },
    ]

    // The first lock after the supersede copies the roster onto the new version.
    const relocked = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(relocked.rows[0]).toMatchObject({ version_number: 2, status: 'ready_for_signature' })
    expect(await slotsOf(relocked.rows[0].id)).toEqual(roster)

    // Locking the same content again returns that version and leaves its slots as they are.
    const again = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(again.rows[0]).toMatchObject({ id: relocked.rows[0].id, status: 'ready_for_signature' })
    expect(await slotsOf(relocked.rows[0].id)).toEqual(roster)
    expect(await slotsOf(first.rows[0].id)).toEqual(roster)
  })

  // One roster, shown and bound: the list a person sees and confirms is the
  // list the next lock binds. The first change to the roster after a lock
  // starts from the locked roster, so nobody a version has bound falls away
  // because someone else was added.
  it('binds every signer of the locked roster when one more is added after the lock', async () => {
    const owner = await seedCompany()
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES ($1, $2, $3, 'Styrelseledamot', 'Anna Andersson'),
              ($1, $2, $3, 'VD', 'Erik Eriksson')`,
      [owner.userId, owner.companyId, owner.fiscalPeriodId],
    )
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const lockedRows = await boundRows(first.rows[0].id)
    expect(lockedRows).toHaveLength(2)

    // A member adds one person, as the dashboard and the v1 API do.
    const added = await withCommittedRoleContext(owner.userId, 'authenticated', (client) =>
      client.query(
        `INSERT INTO public.arsredovisning_signature_requests
           (user_id, company_id, fiscal_period_id, role, signer_name)
         VALUES ($1, $2, $3, 'Styrelseledamot', 'Carl Carlsson')
         RETURNING id`,
        [owner.userId, owner.companyId, owner.fiscalPeriodId],
      ),
    )
    expect(added.rowCount).toBe(1)
    expect(await workingRoster(owner)).toEqual([
      'Styrelseledamot: Anna Andersson',
      'Styrelseledamot: Carl Carlsson',
      'VD: Erik Eriksson',
    ])

    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(second.rows[0]).toMatchObject({ version_number: 2, status: 'ready_for_signature' })
    expect(await signersOfVersion(second.rows[0].id)).toEqual([
      'Styrelseledamot: Anna Andersson',
      'Styrelseledamot: Carl Carlsson',
      'VD: Erik Eriksson',
    ])
    expect(await workingRoster(owner)).toEqual([])
    // The locked version keeps exactly the rows it bound.
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)
  })

  it('removes a signer a locked version has bound from the working roster, and the next lock binds the rest', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['Styrelseledamot', 'Carl Carlsson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const lockedRows = await boundRows(first.rows[0].id)
    const carl = await boundSlotId(first.rows[0].id, 'Carl Carlsson')

    // A member cannot delete a slot a version has bound.
    const deleted = await withCommittedRoleContext(owner.userId, 'authenticated', (client) =>
      client.query('DELETE FROM public.arsredovisning_signature_requests WHERE id = $1 RETURNING id', [carl]),
    )
    expect(deleted.rowCount).toBe(0)

    // The dry run names the person and writes nothing.
    expect(await removeSigner(owner, owner.userId, carl, { dryRun: true })).toEqual([
      { role: 'Styrelseledamot', signer_name: 'Carl Carlsson' },
    ])
    expect(await workingRoster(owner)).toEqual([])

    expect(await removeSigner(owner, owner.userId, carl)).toEqual([
      { role: 'Styrelseledamot', signer_name: 'Carl Carlsson' },
    ])
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Anna Andersson', 'VD: Erik Eriksson'])
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)

    // Already off the working roster: nothing more to remove under that slot.
    expect(await removeSigner(owner, owner.userId, carl)).toEqual([])

    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(second.rows[0]).toMatchObject({ version_number: 2, status: 'ready_for_signature' })
    expect(await signersOfVersion(second.rows[0].id)).toEqual(['Styrelseledamot: Anna Andersson', 'VD: Erik Eriksson'])
    // Carl's slot stays with the version that bound it.
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)
  })

  it('gives nobody a second slot when a person already on the roster is added again', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const lockedRows = await boundRows(first.rows[0].id)
    const add = (role: string, name: string) =>
      withCommittedRoleContext(owner.userId, 'authenticated', (client) =>
        client.query(
          `INSERT INTO public.arsredovisning_signature_requests
             (user_id, company_id, fiscal_period_id, role, signer_name)
           VALUES ($1, $2, $3, $4, $5)`,
          [owner.userId, owner.companyId, owner.fiscalPeriodId, role, name],
        ),
      )

    // The same person as the lock tells people apart: role and name, trimmed, in any case.
    await add('styrelseledamot', ' anna andersson ')
    expect(await workingRoster(owner)).toEqual(['VD: Erik Eriksson', 'styrelseledamot:  anna andersson '])
    await expect(add('Styrelseledamot', 'Anna Andersson')).rejects.toThrow(/uq_arsredovisning_sigreq_unbound_roster/)
    await add('Styrelseledamot', 'Carl Carlsson')
    await expect(add('Styrelseledamot', 'Carl Carlsson')).rejects.toThrow(/uq_arsredovisning_sigreq_unbound_roster/)

    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(await signersOfVersion(second.rows[0].id)).toHaveLength(3)
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)
  })

  it('binds the first roster as it is, and adds nothing when unchanged content is locked again', async () => {
    const owner = await seedCompany()
    // Two members' own inserts before any version exists: nothing to copy.
    for (const name of ['Anna Andersson', 'Erik Eriksson']) {
      await withCommittedRoleContext(owner.userId, 'authenticated', (client) =>
        client.query(
          `INSERT INTO public.arsredovisning_signature_requests
             (user_id, company_id, fiscal_period_id, role, signer_name)
           VALUES ($1, $2, $3, 'Styrelseledamot', $4)`,
          [owner.userId, owner.companyId, owner.fiscalPeriodId, name],
        ),
      )
    }
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Anna Andersson', 'Styrelseledamot: Erik Eriksson'])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const firstRows = await boundRows(first.rows[0].id)
    expect(firstRows).toHaveLength(2)

    // One more person, a new version, and then the same content locked once more.
    await seedRoster(owner, [['VD', 'Carl Carlsson']], 'authenticated')
    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    const secondRows = await boundRows(second.rows[0].id)
    expect(secondRows).toHaveLength(3)
    const again = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(again.rows[0]).toMatchObject({ id: second.rows[0].id, status: 'ready_for_signature' })
    expect(await boundRows(second.rows[0].id)).toEqual(secondRows)
    expect(await boundRows(first.rows[0].id)).toEqual(firstRows)
    expect(await workingRoster(owner)).toEqual([])
  })

  it('copies the locked roster at a lock with no roster change, and at the first change after a reopen', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const firstRows = await boundRows(first.rows[0].id)
    // An owner reopen supersedes the locked version; its slots stay with it.
    const supersede = (versionId: string) =>
      getPool().query(`UPDATE public.annual_report_versions SET status = 'superseded' WHERE id = $1`, [versionId])
    await supersede(first.rows[0].id)

    // No roster change: the lock copies the roster, as before.
    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(await signersOfVersion(second.rows[0].id)).toEqual(['Styrelseledamot: Anna Andersson', 'VD: Erik Eriksson'])
    const secondRows = await boundRows(second.rows[0].id)
    await supersede(second.rows[0].id)

    // A change after the reopen starts from the roster locked last.
    await seedRoster(owner, [['Styrelseledamot', 'Carl Carlsson']], 'authenticated')
    expect(await rosterInOrder(owner)).toEqual(['Anna Andersson', 'Erik Eriksson', 'Carl Carlsson'])
    const third = await createVersion({ ...owner, hash: 'c'.repeat(64), status: 'ready_for_signature' })
    expect(await signersOfVersion(third.rows[0].id)).toEqual([
      'Styrelseledamot: Anna Andersson',
      'Styrelseledamot: Carl Carlsson',
      'VD: Erik Eriksson',
    ])
    expect(await boundRows(first.rows[0].id)).toEqual(firstRows)
    expect(await boundRows(second.rows[0].id)).toEqual(secondRows)
  })

  it('refuses a roster change from a member without a writing role, and from a stranger', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const lockedRows = await boundRows(first.rows[0].id)
    const anna = await boundSlotId(first.rows[0].id, 'Anna Andersson')
    const viewerId = await insertAuthUser()
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [owner.companyId, viewerId],
    )
    const strangerId = await insertAuthUser()
    const add = (userId: string) =>
      withCommittedRoleContext(userId, 'authenticated', (client) =>
        client.query(
          `INSERT INTO public.arsredovisning_signature_requests
             (user_id, company_id, fiscal_period_id, role, signer_name)
           VALUES ($1, $2, $3, 'Styrelseledamot', 'Carl Carlsson')`,
          [userId, owner.companyId, owner.fiscalPeriodId],
        ),
      )

    await expect(add(viewerId)).rejects.toThrow(/no write access/i)
    await expect(removeSigner(owner, viewerId, anna)).rejects.toThrow(/no write access/i)
    await expect(add(strangerId)).rejects.toThrow(/row-level security/i)
    // A stranger sees no slot of the company: nothing to remove.
    expect(await removeSigner(owner, strangerId, anna)).toEqual([])
    // Acting as someone else is refused outright.
    await expect(removeSigner(owner, owner.userId, anna, { actingAs: viewerId })).rejects.toThrow(
      /must match authenticated user/i,
    )

    expect(await workingRoster(owner)).toEqual([])
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)
  })

  it('removes only what is on the working roster', async () => {
    const owner = await seedCompany()
    const other = await seedCompany()
    await seedRoster(other, [['Styrelseledamot', 'Olle Olsson']])
    const foreign = await getPool().query<{ id: string }>(
      `SELECT id FROM public.arsredovisning_signature_requests WHERE company_id = $1`,
      [other.companyId],
    )
    await seedRoster(owner, [['Styrelseledamot', 'Anna Andersson']])

    // Before any lock: an unbound slot is deleted, and the roster may be left empty.
    const unbound = await getPool().query<{ id: string }>(
      `SELECT id FROM public.arsredovisning_signature_requests WHERE company_id = $1`,
      [owner.companyId],
    )
    expect(await removeSigner(owner, owner.userId, randomUUID())).toEqual([])
    expect(await removeSigner(owner, owner.userId, foreign.rows[0].id)).toEqual([])
    expect(await removeSigner(owner, owner.userId, unbound.rows[0].id)).toEqual([
      { role: 'Styrelseledamot', signer_name: 'Anna Andersson' },
    ])
    expect(await workingRoster(owner)).toEqual([])

    // The only signer of a locked roster: an empty working roster cannot be kept, so nothing is removed.
    await seedRoster(owner, [['Styrelseledamot', 'Anna Andersson']])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const anna = await boundSlotId(first.rows[0].id, 'Anna Andersson')
    expect(await removeSigner(owner, owner.userId, anna, { dryRun: true })).toEqual([])
    expect(await removeSigner(owner, owner.userId, anna)).toEqual([])
    expect(await workingRoster(owner)).toEqual([])

    // The person who signs instead is added first; then the one who leaves is removed.
    await seedRoster(owner, [['Styrelseledamot', 'Carl Carlsson']], 'authenticated')
    expect(await removeSigner(owner, owner.userId, anna)).toEqual([
      { role: 'Styrelseledamot', signer_name: 'Anna Andersson' },
    ])
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Carl Carlsson'])
    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(await signersOfVersion(second.rows[0].id)).toEqual(['Styrelseledamot: Carl Carlsson'])

    // A slot of an older version is not the roster any more.
    expect(await removeSigner(owner, owner.userId, anna)).toEqual([])
    expect(await signersOfVersion(first.rows[0].id)).toEqual(['Styrelseledamot: Anna Andersson'])
  })

  it('puts the period back on the locked roster when the signer added after the lock is removed again', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    // One signature is already on the locked version.
    await getPool().query(
      `UPDATE public.arsredovisning_signature_requests
       SET status = 'signed', signed_at = now(),
           signing_method = 'paper_original', evidence_reference = 'archive:A-1',
           evidence_recorded_by = $2, evidence_recorded_at = now()
       WHERE id = $1`,
      [await boundSlotId(first.rows[0].id, 'Anna Andersson'), owner.userId],
    )
    const lockedRows = await boundRows(first.rows[0].id)

    await seedRoster(owner, [['Styrelseledamot', 'Carl Carlsson']], 'authenticated')
    expect(await workingRoster(owner)).toHaveLength(3)
    const carl = await getPool().query<{ id: string }>(
      `SELECT id FROM public.arsredovisning_signature_requests
       WHERE company_id = $1 AND annual_report_version_id IS NULL AND signer_name = 'Carl Carlsson'`,
      [owner.companyId],
    )
    expect(await removeSigner(owner, owner.userId, carl.rows[0].id)).toEqual([
      { role: 'Styrelseledamot', signer_name: 'Carl Carlsson' },
    ])
    // The copy said nothing the locked version does not: it is gone, and the
    // version with its signature is the roster again.
    expect(await workingRoster(owner)).toEqual([])
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)
    const status = await getPool().query<{ status: string }>(
      'SELECT status FROM public.annual_report_versions WHERE id = $1',
      [first.rows[0].id],
    )
    expect(status.rows[0].status).toBe('ready_for_signature')
  })

  it('puts the period back on the locked roster when the signer removed after the lock is added back', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['Styrelseledamot', 'Carl Carlsson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const lockedRows = await boundRows(first.rows[0].id)
    expect(await removeSigner(owner, owner.userId, await boundSlotId(first.rows[0].id, 'Carl Carlsson'))).toHaveLength(1)
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Anna Andersson', 'VD: Erik Eriksson'])

    // Added back as he was written: the roster says nothing the locked version does not.
    await seedRoster(owner, [['Styrelseledamot', 'Carl Carlsson']], 'authenticated')
    expect(await workingRoster(owner)).toEqual([])
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)

    // A person already on the locked roster, added as the first change by a
    // member's own insert: nothing is left behind either.
    await seedRoster(owner, [['VD', 'Erik Eriksson']], 'authenticated')
    expect(await workingRoster(owner)).toEqual([])
  })

  it('keeps a roster that differs from the locked one only in how a name is written', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    // The name is written anew: the person is removed, then added as they are to be printed.
    expect(await removeSigner(owner, owner.userId, await boundSlotId(first.rows[0].id, 'Anna Andersson'))).toHaveLength(1)
    await seedRoster(
      owner,
      [
        ['Styrelseledamot', 'Anna ANDERSSON'],
        ['Styrelseledamot', 'Carl Carlsson'],
      ],
      'authenticated',
    )
    const carl = await getPool().query<{ id: string }>(
      `SELECT id FROM public.arsredovisning_signature_requests
       WHERE company_id = $1 AND annual_report_version_id IS NULL AND signer_name = 'Carl Carlsson'`,
      [owner.companyId],
    )
    expect(await removeSigner(owner, owner.userId, carl.rows[0].id)).toHaveLength(1)
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Anna ANDERSSON', 'VD: Erik Eriksson'])

    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(await signersOfVersion(second.rows[0].id)).toEqual(['Styrelseledamot: Anna ANDERSSON', 'VD: Erik Eriksson'])
  })

  it('keeps the working roster when the locked version holds one person in two spellings: equal is equal to the letter, both ways', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    // A version locked before 20261019182200 could get the previous roster
    // copied onto its own: one person twice, written two ways.
    await writeWithoutTriggers(
      `INSERT INTO public.arsredovisning_signature_requests
         (user_id, company_id, fiscal_period_id, role, signer_name, annual_report_version_id)
       VALUES ($1, $2, $3, 'Styrelseledamot', 'anna andersson', $4)`,
      [owner.userId, owner.companyId, owner.fiscalPeriodId, first.rows[0].id],
    )
    const lockedRows = await boundRows(first.rows[0].id)

    // The roster starts from the locked one, the person once.
    await seedRoster(owner, [['Styrelseledamot', 'Carl Carlsson']], 'authenticated')
    expect(await workingRoster(owner)).toEqual([
      'Styrelseledamot: Carl Carlsson',
      'Styrelseledamot: anna andersson',
      'VD: Erik Eriksson',
    ])
    expect(await removeSigner(owner, owner.userId, await unboundSlotOf(owner, 'Carl Carlsson'))).toHaveLength(1)
    // What is left is not the locked roster to the letter (it lacks the
    // other spelling): it stays, and the next lock binds the person once.
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: anna andersson', 'VD: Erik Eriksson'])
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)

    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(await signersOfVersion(second.rows[0].id)).toEqual(['Styrelseledamot: anna andersson', 'VD: Erik Eriksson'])
  })

  it('copies the locked roster only to start a working roster: a call once it has one puts back no one removed', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    expect(await removeSigner(owner, owner.userId, await boundSlotId(first.rows[0].id, 'Erik Eriksson'))).toHaveLength(1)
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Anna Andersson'])

    await withCommittedRoleContext(owner.userId, 'authenticated', (client) =>
      client.query(`SELECT public.copy_annual_report_signer_roster($1, $2, $3)`, [
        owner.companyId,
        owner.fiscalPeriodId,
        owner.userId,
      ]),
    )
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Anna Andersson'])
  })

  it('settles the roster under the period lock that a lock of the same period takes', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [['Styrelseledamot', 'Anna Andersson']])
    await createVersion({ ...owner, status: 'ready_for_signature' })
    const settler = await getClient()
    const other = await getClient()
    try {
      await settler.query('BEGIN')
      await settler.query(`SELECT public.settle_annual_report_signer_roster($1, $2)`, [owner.companyId, owner.fiscalPeriodId])
      await other.query('BEGIN')
      const free = await other.query<{ taken: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0)) AS taken`,
        [owner.companyId, owner.fiscalPeriodId],
      )
      // Held by the settle until its transaction ends.
      expect(free.rows[0].taken).toBe(false)
      await other.query('ROLLBACK')
      await settler.query('COMMIT')
    } catch (error) {
      await settler.query('ROLLBACK').catch(() => {})
      await other.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      settler.release()
      other.release()
    }
  })

  it('keeps the signers of a version filed or registered at Bolagsverket, and still undoes a signer added since', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const lockedRows = await boundRows(first.rows[0].id)
    const anna = await boundSlotId(first.rows[0].id, 'Anna Andersson')

    for (const status of ['filed', 'registered']) {
      // The state only: the filing itself is not what is tested here.
      await writeWithoutTriggers(`UPDATE public.annual_report_versions SET status = $2 WHERE id = $1`, [
        first.rows[0].id,
        status,
      ])
      expect(await removeSigner(owner, owner.userId, anna, { dryRun: true })).toEqual([])
      expect(await removeSigner(owner, owner.userId, anna)).toEqual([])
      expect(await workingRoster(owner)).toEqual([])
    }

    // A signer added after the filing starts a working roster from the filed one.
    await seedRoster(owner, [['Styrelseledamot', 'Carl Carlsson']], 'authenticated')
    expect(await workingRoster(owner)).toEqual([
      'Styrelseledamot: Anna Andersson',
      'Styrelseledamot: Carl Carlsson',
      'VD: Erik Eriksson',
    ])
    // The filed version's signers stay on it, by their copies too.
    expect(await removeSigner(owner, owner.userId, await unboundSlotOf(owner, 'Anna Andersson'))).toEqual([])
    expect(await workingRoster(owner)).toHaveLength(3)
    // The one added can be removed again: the roster is the filed version's.
    expect(await removeSigner(owner, owner.userId, await unboundSlotOf(owner, 'Carl Carlsson'))).toEqual([
      { role: 'Styrelseledamot', signer_name: 'Carl Carlsson' },
    ])
    expect(await workingRoster(owner)).toEqual([])
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)
  })

  it('makes a roster change wait for a lock of the same period, and the change after it starts from the new version', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const locker = await getClient()
    const adder = await getClient()
    try {
      // The lock create_annual_report_version takes for the period, held open.
      await locker.query('BEGIN')
      await locker.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))`, [
        owner.companyId,
        owner.fiscalPeriodId,
      ])
      await adder.query('BEGIN')
      const adderPid = await adder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const added = adder.query(
        `INSERT INTO public.arsredovisning_signature_requests
           (user_id, company_id, fiscal_period_id, role, signer_name)
         VALUES ($1, $2, $3, 'Styrelseledamot', 'Carl Carlsson')`,
        [owner.userId, owner.companyId, owner.fiscalPeriodId],
      )
      // Handled from the start: an add that fails before it reaches the lock
      // is the error the test reports, not an unhandled rejection behind the
      // lock wait's timeout. Awaited below, it still throws.
      let addFailure: unknown
      added.catch((error: unknown) => {
        addFailure = error
      })
      try {
        await waitForAdvisoryLock(adderPid.rows[0].pid)
      } catch (error) {
        throw addFailure ?? error
      }
      // While the add waits, the roster is bound: both slots go to a version of their own.
      const version = await locker.query<{ id: string }>(
        `INSERT INTO public.annual_report_versions
           (company_id, fiscal_period_id, user_id, version_number, schema_version, framework, status,
            report_data, content_hash, finalized_at, finalized_by)
         VALUES ($1, $2, $3, 1, '1.0', 'k2', 'ready_for_signature', $4::jsonb, $5, now(), $3)
         RETURNING id`,
        [owner.companyId, owner.fiscalPeriodId, owner.userId, JSON.stringify(reportData(owner.fiscalPeriodId)), 'a'.repeat(64)],
      )
      await locker.query(
        `UPDATE public.arsredovisning_signature_requests
         SET annual_report_version_id = $1
         WHERE company_id = $2 AND fiscal_period_id = $3 AND annual_report_version_id IS NULL`,
        [version.rows[0].id, owner.companyId, owner.fiscalPeriodId],
      )
      await locker.query('COMMIT')
      await added
      await adder.query('COMMIT')

      // The add ran after the lock: it started from the roster that was just bound.
      expect(await signersOfVersion(version.rows[0].id)).toEqual(['Styrelseledamot: Anna Andersson', 'VD: Erik Eriksson'])
      expect(await workingRoster(owner)).toEqual([
        'Styrelseledamot: Anna Andersson',
        'Styrelseledamot: Carl Carlsson',
        'VD: Erik Eriksson',
      ])
    } catch (error) {
      await locker.query('ROLLBACK').catch(() => {})
      await adder.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      locker.release()
      adder.release()
    }
  })

  it('leaves a roster that held unbound slots before this rule as it is: what is shown is still what is bound', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    // A signer added after the lock before the rule existed: the one unbound slot, no copies.
    const legacy = await getClient()
    try {
      await legacy.query('BEGIN')
      await legacy.query(`SET LOCAL session_replication_role = replica`)
      await legacy.query(
        `INSERT INTO public.arsredovisning_signature_requests
           (user_id, company_id, fiscal_period_id, role, signer_name)
         VALUES ($1, $2, $3, 'Styrelseledamot', 'Carl Carlsson')`,
        [owner.userId, owner.companyId, owner.fiscalPeriodId],
      )
      await legacy.query('COMMIT')
    } catch (error) {
      await legacy.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      legacy.release()
    }
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Carl Carlsson'])

    // The roster has slots of its own: one more signer is added to them, and nothing is copied.
    await seedRoster(owner, [['Styrelseledamot', 'Dana Danielsson']], 'authenticated')
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Carl Carlsson', 'Styrelseledamot: Dana Danielsson'])
    // A signer of the locked version is not on that roster: nothing to remove under the bound slot.
    expect(await removeSigner(owner, owner.userId, await boundSlotId(first.rows[0].id, 'Anna Andersson'))).toEqual([])

    const second = await createVersion({ ...owner, hash: 'b'.repeat(64), status: 'ready_for_signature' })
    expect(await signersOfVersion(second.rows[0].id)).toEqual([
      'Styrelseledamot: Carl Carlsson',
      'Styrelseledamot: Dana Danielsson',
    ])
  })

  it('still lets the one signer added before this rule be removed: the roster is the locked version\'s again', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const lockedRows = await boundRows(first.rows[0].id)
    const legacy = await getClient()
    let carl: string
    try {
      await legacy.query('BEGIN')
      await legacy.query(`SET LOCAL session_replication_role = replica`)
      const inserted = await legacy.query<{ id: string }>(
        `INSERT INTO public.arsredovisning_signature_requests
           (user_id, company_id, fiscal_period_id, role, signer_name)
         VALUES ($1, $2, $3, 'Styrelseledamot', 'Carl Carlsson')
         RETURNING id`,
        [owner.userId, owner.companyId, owner.fiscalPeriodId],
      )
      carl = inserted.rows[0].id
      await legacy.query('COMMIT')
    } catch (error) {
      await legacy.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      legacy.release()
    }
    // The locked version does not have Carl, so removing him shows: the undo it was before.
    expect(await removeSigner(owner, owner.userId, carl)).toEqual([{ role: 'Styrelseledamot', signer_name: 'Carl Carlsson' }])
    expect(await workingRoster(owner)).toEqual([])
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)
  })

  it('does not remove the last signer on the roster while the locked version has that person', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const lockedRows = await boundRows(first.rows[0].id)
    const unboundSlotId = async (signerName: string) =>
      (
        await getPool().query<{ id: string }>(
          `SELECT id FROM public.arsredovisning_signature_requests
           WHERE company_id = $1 AND annual_report_version_id IS NULL AND status = 'pending' AND signer_name = $2`,
          [owner.companyId, signerName],
        )
      ).rows[0].id

    expect(await removeSigner(owner, owner.userId, await boundSlotId(first.rows[0].id, 'Anna Andersson'))).toHaveLength(1)
    expect(await workingRoster(owner)).toEqual(['VD: Erik Eriksson'])
    // Erik is the last one, and the locked version has him: with no unbound
    // slot the roster would read as the locked one, Erik on it. Refused by
    // either slot, and nothing changes.
    const erikBound = await boundSlotId(first.rows[0].id, 'Erik Eriksson')
    expect(await removeSigner(owner, owner.userId, await unboundSlotId('Erik Eriksson'), { dryRun: true })).toEqual([])
    expect(await removeSigner(owner, owner.userId, await unboundSlotId('Erik Eriksson'))).toEqual([])
    expect(await removeSigner(owner, owner.userId, erikBound)).toEqual([])
    expect(await workingRoster(owner)).toEqual(['VD: Erik Eriksson'])

    // The person who signs instead is added first; then Erik goes.
    await seedRoster(owner, [['Styrelseledamot', 'Carl Carlsson']], 'authenticated')
    expect(await removeSigner(owner, owner.userId, erikBound)).toHaveLength(1)
    expect(await workingRoster(owner)).toEqual(['Styrelseledamot: Carl Carlsson'])

    // Carl is the last one too, but the locked version does not have him: he
    // is gone with the removal, and the roster is the locked version's again.
    expect(await removeSigner(owner, owner.userId, await unboundSlotId('Carl Carlsson'))).toHaveLength(1)
    expect(await workingRoster(owner)).toEqual([])
    expect(await boundRows(first.rows[0].id)).toEqual(lockedRows)
  })

  it('copies the roster for the trusted service too, under the acting user', async () => {
    const owner = await seedCompany()
    await seedRoster(owner, [
      ['Styrelseledamot', 'Anna Andersson'],
      ['VD', 'Erik Eriksson'],
    ])
    const first = await createVersion({ ...owner, status: 'ready_for_signature' })
    const actorId = await insertAuthUser()
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role) VALUES ($1, $2, 'admin')`,
      [owner.companyId, actorId],
    )

    // Two people in one statement: the locked roster is copied once.
    await withCommittedRoleContext(actorId, 'service_role', (client) =>
      client.query(
        `INSERT INTO public.arsredovisning_signature_requests
           (user_id, company_id, fiscal_period_id, role, signer_name)
         VALUES ($1, $2, $3, 'Styrelseledamot', 'Carl Carlsson'),
                ($1, $2, $3, 'Styrelseledamot', 'Dana Danielsson')`,
        [actorId, owner.companyId, owner.fiscalPeriodId],
      ),
    )
    expect(await rosterInOrder(owner)).toHaveLength(4)
    const copiedBy = await getPool().query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM public.arsredovisning_signature_requests
       WHERE company_id = $1 AND annual_report_version_id IS NULL`,
      [owner.companyId],
    )
    expect(copiedBy.rows).toEqual([{ user_id: actorId }])

    const erik = await boundSlotId(first.rows[0].id, 'Erik Eriksson')
    expect(await removeSigner(owner, actorId, erik, { role: 'service_role' })).toEqual([
      { role: 'VD', signer_name: 'Erik Eriksson' },
    ])
    expect(await workingRoster(owner)).toEqual([
      'Styrelseledamot: Anna Andersson',
      'Styrelseledamot: Carl Carlsson',
      'Styrelseledamot: Dana Danielsson',
    ])
  })

  it('rejects validation rows linked to another company version', async () => {
    const first = await seedCompany()
    const second = await seedCompany()
    const version = await createVersion(first)
    await expect(
      getPool().query(
        `INSERT INTO public.annual_report_validation_runs
           (company_id, fiscal_period_id, version_id, user_id, validation_layer, status)
         VALUES ($1, $2, $3, $4, 'local', 'passed')`,
        [second.companyId, second.fiscalPeriodId, version.rows[0].id, second.userId],
      ),
    ).rejects.toThrow(/belongs to another company or period/i)
  })

  it('keeps validation history insert-only for authenticated callers', async () => {
    const owner = await seedCompany()
    const version = await createVersion(owner)
    const validationId = randomUUID()

    const inserted = await withCommittedRoleContext(owner.userId, 'authenticated', (client) =>
      client.query(
        `INSERT INTO public.annual_report_validation_runs
           (id, company_id, fiscal_period_id, version_id, user_id, validation_layer, status)
         VALUES ($1, $2, $3, $4, $5, 'local', 'passed')
         RETURNING id`,
        [
          validationId,
          owner.companyId,
          owner.fiscalPeriodId,
          version.rows[0].id,
          owner.userId,
        ],
      ),
    )
    expect(inserted.rowCount).toBe(1)

    const updated = await withUserContext(owner.userId, (client) =>
      client.query(
        `UPDATE public.annual_report_validation_runs
         SET status = 'failed'
         WHERE id = $1
         RETURNING id`,
        [validationId],
      ),
    )
    expect(updated.rowCount).toBe(0)

    const deleted = await withUserContext(owner.userId, (client) =>
      client.query(
        `DELETE FROM public.annual_report_validation_runs
         WHERE id = $1
         RETURNING id`,
        [validationId],
      ),
    )
    expect(deleted.rowCount).toBe(0)
  })

  it('serializes concurrent final signatures and completes the version exactly once', async () => {
    const owner = await seedCompany()
    const firstSignatureId = randomUUID()
    const secondSignatureId = randomUUID()
    await getPool().query(
      `INSERT INTO public.arsredovisning_signature_requests
         (id, user_id, company_id, fiscal_period_id, role, signer_name)
       VALUES
         ($1, $3, $4, $5, 'Styrelseledamot', 'Anna Andersson'),
         ($2, $3, $4, $5, 'VD', 'Erik Eriksson')`,
      [
        firstSignatureId,
        secondSignatureId,
        owner.userId,
        owner.companyId,
        owner.fiscalPeriodId,
      ],
    )
    const version = await createVersion({ ...owner, status: 'ready_for_signature' })

    const firstClient = await getClient()
    const secondClient = await getClient()
    try {
      await firstClient.query('BEGIN')
      await secondClient.query('BEGIN')
      const secondPid = await secondClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')

      await firstClient.query(
        `UPDATE public.arsredovisning_signature_requests
         SET status = 'signed', signed_at = now(),
             signing_method = 'paper_original', evidence_reference = 'archive:A-1',
             evidence_recorded_by = $2, evidence_recorded_at = now()
         WHERE id = $1`,
        [firstSignatureId, owner.userId],
      )

      const secondUpdate = secondClient.query(
        `UPDATE public.arsredovisning_signature_requests
         SET status = 'signed', signed_at = now(),
             signing_method = 'paper_original', evidence_reference = 'archive:A-2',
             evidence_recorded_by = $2, evidence_recorded_at = now()
         WHERE id = $1`,
        [secondSignatureId, owner.userId],
      )
      await waitForAdvisoryLock(secondPid.rows[0].pid)
      await firstClient.query('COMMIT')
      await secondUpdate
      await secondClient.query('COMMIT')

      const signedVersion = await getPool().query<{ status: string }>(
        `SELECT status
         FROM public.annual_report_versions
         WHERE id = $1`,
        [version.rows[0].id],
      )
      expect(signedVersion.rows[0].status).toBe('signed')
    } catch (error) {
      await firstClient.query('ROLLBACK').catch(() => {})
      await secondClient.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      firstClient.release()
      secondClient.release()
    }
  })
})
