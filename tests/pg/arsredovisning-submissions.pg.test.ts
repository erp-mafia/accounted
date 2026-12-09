import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertAuthUser } from './fixtures'

// pg-real coverage for 20260622120000_bolagsverket_arsredovisning_submissions:
// RLS isolation on all three tables, the post-upload immutability trigger, and
// the status-transition state machine (GUIDE §5.2.2). The trigger function is
// restated by 20260721160000 and 20261209124513 (a refused upload: sending →
// error).

async function insertSubmission(
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  overrides: {
    status?: string
    uploadedAt?: string | null
    idnummer?: string | null
    uploadStartedAt?: string | null
    kontrollsumma?: string | null
  } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.arsredovisning_submissions
       (id, company_id, user_id, fiscal_period_id, taxonomy_version, entry_point, status, uploaded_at, idnummer,
        upload_started_at, kontrollsumma)
     VALUES ($1, $2, $3, $4, '2024-09-12', 'k2-ab-risbs-2024-09-12', $5, $6, $7, $8, $9)`,
    [
      id,
      companyId,
      userId,
      fiscalPeriodId,
      overrides.status ?? 'draft',
      overrides.uploadedAt ?? null,
      overrides.idnummer ?? null,
      overrides.uploadStartedAt ?? null,
      overrides.kontrollsumma ?? null,
    ],
  )
  return id
}

describe('arsredovisning_submissions RLS', () => {
  it('members see their company rows, outsiders see nothing', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const outsider = await insertAuthUser()
    await insertSubmission(companyId, userId, fiscalPeriodId)

    const ownRows = await withUserContext(userId, async (client) => {
      const res = await client.query(
        `SELECT id FROM public.arsredovisning_submissions WHERE company_id = $1`,
        [companyId],
      )
      return res.rowCount
    })
    expect(ownRows).toBe(1)

    const outsiderRows = await withUserContext(outsider, async (client) => {
      const res = await client.query(
        `SELECT id FROM public.arsredovisning_submissions WHERE company_id = $1`,
        [companyId],
      )
      return res.rowCount
    })
    expect(outsiderRows).toBe(0)
  })

  it('users cannot DELETE submissions (no policy: audit trail)', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertSubmission(companyId, userId, fiscalPeriodId)

    const deleted = await withUserContext(userId, async (client) => {
      const res = await client.query(
        `DELETE FROM public.arsredovisning_submissions WHERE id = $1`,
        [id],
      )
      return res.rowCount
    })
    expect(deleted).toBe(0)
  })
})

describe('arsredovisning_submissions immutability after upload', () => {
  it('freezes identity/fingerprint columns once uploaded_at is set', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'uploaded',
      uploadedAt: new Date().toISOString(),
      idnummer: '49679',
    })

    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_submissions SET idnummer = 'tampered' WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/kan inte ändras/)

    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_submissions SET taxonomy_version = '2021-10-31' WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/kan inte ändras/)
  })

  it('still allows status-tracking updates after upload', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'uploaded',
      uploadedAt: new Date().toISOString(),
    })

    const res = await getPool().query(
      `UPDATE public.arsredovisning_submissions
         SET status = 'inkommen', error_message = NULL
       WHERE id = $1 RETURNING status`,
      [id],
    )
    expect(res.rows[0].status).toBe('inkommen')
  })

  it('draft rows remain freely editable', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertSubmission(companyId, userId, fiscalPeriodId)
    const res = await getPool().query(
      `UPDATE public.arsredovisning_submissions
         SET entry_point = 'k2-ab-risbs-2024-09-12', kontrollera_utfall = '[]'::jsonb
       WHERE id = $1 RETURNING entry_point`,
      [id],
    )
    expect(res.rows[0].entry_point).toBe('k2-ab-risbs-2024-09-12')
  })
})

describe('arsredovisning_submissions audit survival on user deletion', () => {
  it('keeps the submission row with user_id NULL when the filing user is deleted', async () => {
    const { companyId, fiscalPeriodId } = await seedCompany()
    // A separate filer (not the company creator) so the company itself survives.
    const filer = await insertAuthUser()
    const id = await insertSubmission(companyId, filer, fiscalPeriodId, {
      status: 'uploaded',
      uploadedAt: new Date().toISOString(),
      idnummer: '70001',
    })

    await getPool().query(`DELETE FROM auth.users WHERE id = $1`, [filer])

    const res = await getPool().query(
      `SELECT user_id, status, idnummer FROM public.arsredovisning_submissions WHERE id = $1`,
      [id],
    )
    expect(res.rowCount).toBe(1)
    expect(res.rows[0].user_id).toBeNull()
    expect(res.rows[0].status).toBe('uploaded')
    expect(res.rows[0].idnummer).toBe('70001')
  })

  it('keeps avtal acceptances with user_id NULL when the accepting user is deleted', async () => {
    const { companyId } = await seedCompany()
    const acceptor = await insertAuthUser()
    const inserted = await getPool().query(
      `INSERT INTO public.bolagsverket_avtal_acceptances (company_id, user_id, avtalstext_andrad)
       VALUES ($1, $2, '2017-12-06') RETURNING id`,
      [companyId, acceptor],
    )

    await getPool().query(`DELETE FROM auth.users WHERE id = $1`, [acceptor])

    const res = await getPool().query(
      `SELECT user_id FROM public.bolagsverket_avtal_acceptances WHERE id = $1`,
      [inserted.rows[0].id],
    )
    expect(res.rowCount).toBe(1)
    expect(res.rows[0].user_id).toBeNull()
  })
})

describe('arsredovisning_submissions status machine', () => {
  it('follows the documented flow inkommen → forelagd → komplettering → registrerad', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'uploaded',
      uploadedAt: new Date().toISOString(),
    })
    for (const next of ['inkommen', 'forelagd', 'komplettering', 'registrerad']) {
      await getPool().query(
        `UPDATE public.arsredovisning_submissions SET status = $2 WHERE id = $1`,
        [id, next],
      )
    }
    const final = await getPool().query(
      `SELECT status, registered_at FROM public.arsredovisning_submissions WHERE id = $1`,
      [id],
    )
    expect(final.rows[0].status).toBe('registrerad')
  })

  it('allows forward jumps between Bolagsverket-asserted statuses (missed webhooks)', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    // uploaded → komplettering directly (skipping inkommen + forelagd).
    const skipAhead = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'uploaded',
      uploadedAt: new Date().toISOString(),
    })
    const res1 = await getPool().query(
      `UPDATE public.arsredovisning_submissions SET status = 'komplettering' WHERE id = $1 RETURNING status`,
      [skipAhead],
    )
    expect(res1.rows[0].status).toBe('komplettering')

    // inkommen → komplettering (skipping forelagd).
    const inkommen = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'uploaded',
      uploadedAt: new Date().toISOString(),
    })
    await getPool().query(
      `UPDATE public.arsredovisning_submissions SET status = 'inkommen' WHERE id = $1`,
      [inkommen],
    )
    const res2 = await getPool().query(
      `UPDATE public.arsredovisning_submissions SET status = 'komplettering' WHERE id = $1 RETURNING status`,
      [inkommen],
    )
    expect(res2.rows[0].status).toBe('komplettering')
  })

  it('allows error capture and retry transitions (draft/kontrollerad → error → draft)', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertSubmission(companyId, userId, fiscalPeriodId, { status: 'kontrollerad' })
    const errored = await getPool().query(
      `UPDATE public.arsredovisning_submissions
         SET status = 'error', error_message = 'inlamning failed'
       WHERE id = $1 RETURNING status, error_message`,
      [id],
    )
    expect(errored.rows[0].status).toBe('error')
    expect(errored.rows[0].error_message).toBe('inlamning failed')

    const retried = await getPool().query(
      `UPDATE public.arsredovisning_submissions SET status = 'draft' WHERE id = $1 RETURNING status`,
      [id],
    )
    expect(retried.rows[0].status).toBe('draft')
  })

  it('rejects undocumented transitions (registrerad → draft, draft → inkommen)', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'uploaded',
      uploadedAt: new Date().toISOString(),
    })
    await getPool().query(
      `UPDATE public.arsredovisning_submissions SET status = 'registrerad' WHERE id = $1`,
      [id],
    )
    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_submissions SET status = 'draft' WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/Ogiltig statusövergång/)

    const draftId = await insertSubmission(companyId, userId, fiscalPeriodId)
    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_submissions SET status = 'inkommen' WHERE id = $1`,
        [draftId],
      ),
    ).rejects.toThrow(/Ogiltig statusövergång/)
  })
})

describe('arsredovisning_submissions after an upload (20261209124513)', () => {
  it('lets an upload Bolagsverket refused become error, keeping its start, and be tried again', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const startedAt = '2026-12-09T10:00:00.000Z'
    const id = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'sending',
      uploadStartedAt: startedAt,
    })

    const refused = await getPool().query(
      `UPDATE public.arsredovisning_submissions
         SET status = 'error', error_message = 'Felaktig token.'
       WHERE id = $1 RETURNING status, error_message, upload_started_at`,
      [id],
    )
    expect(refused.rows[0].status).toBe('error')
    expect(refused.rows[0].error_message).toBe('Felaktig token.')
    expect(new Date(refused.rows[0].upload_started_at).toISOString()).toBe(startedAt)

    // The next attempt resumes the same row (its request key), as after a
    // failure before the upload.
    const retried = await getPool().query(
      `UPDATE public.arsredovisning_submissions SET status = 'draft' WHERE id = $1 RETURNING status`,
      [id],
    )
    expect(retried.rows[0].status).toBe('draft')
  })

  it('still freezes a sending row: its upload start and its document cannot change on the way to error', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'sending',
      uploadStartedAt: '2026-12-09T10:00:00.000Z',
      kontrollsumma: 'digest-a',
    })
    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_submissions SET status = 'error', upload_started_at = now() WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/kan inte ändras/)
    await expect(
      getPool().query(
        `UPDATE public.arsredovisning_submissions SET status = 'error', kontrollsumma = 'digest-b' WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/kan inte ändras/)
  })

  it('keeps every other way out of sending, and an unknown row never becomes error or draft', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const startedAt = '2026-12-09T10:00:00.000Z'
    for (const next of ['uploaded', 'unknown']) {
      const id = await insertSubmission(companyId, userId, fiscalPeriodId, { status: 'sending', uploadStartedAt: startedAt })
      const res = await getPool().query(
        `UPDATE public.arsredovisning_submissions SET status = $2 WHERE id = $1 RETURNING status`,
        [id, next],
      )
      expect(res.rows[0].status).toBe(next)
    }
    for (const next of ['draft', 'kontrollerad', 'inkommen']) {
      const id = await insertSubmission(companyId, userId, fiscalPeriodId, { status: 'sending', uploadStartedAt: startedAt })
      await expect(
        getPool().query(`UPDATE public.arsredovisning_submissions SET status = $2 WHERE id = $1`, [id, next]),
      ).rejects.toThrow(/Ogiltig statusövergång/)
    }
    // Unknown: the document may have arrived, so it is never sent again blindly.
    for (const next of ['error', 'draft']) {
      const id = await insertSubmission(companyId, userId, fiscalPeriodId, { status: 'unknown', uploadStartedAt: startedAt })
      await expect(
        getPool().query(`UPDATE public.arsredovisning_submissions SET status = $2 WHERE id = $1`, [id, next]),
      ).rejects.toThrow(/Ogiltig statusövergång/)
    }
  })

  it("moves a member's stale sending row to unknown with their own client and leaves a fresh one", async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const stale = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'sending',
      uploadStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    })
    const fresh = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'sending',
      uploadStartedAt: new Date().toISOString(),
    })
    // The update settleStaleSending makes (STALE_SENDING_MS = 20 minutes).
    const moved = await withUserContext(userId, async (client) => {
      const res = await client.query(
        `UPDATE public.arsredovisning_submissions
           SET status = 'unknown', error_message = 'avbruten'
         WHERE company_id = $1 AND status = 'sending' AND upload_started_at < now() - interval '20 minutes'
         RETURNING id`,
        [companyId],
      )
      return res.rows.map((row: { id: string }) => row.id)
    })
    expect(moved).toEqual([stale])
    const freshRow = await getPool().query(`SELECT status FROM public.arsredovisning_submissions WHERE id = $1`, [fresh])
    expect(freshRow.rows[0].status).toBe('sending')
  })

  it("lets an unknown upload take the idnummer, upload time and status of Bolagsverket's händelse, once", async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const startedAt = '2026-12-09T10:00:00.000Z'
    const id = await insertSubmission(companyId, userId, fiscalPeriodId, {
      status: 'unknown',
      uploadStartedAt: startedAt,
      kontrollsumma: 'digest-a',
    })
    // idnummer is unique per environment and rows outlive a test: one of its own.
    const idnummer = randomUUID()
    // The write applyHandelse makes for a match by kontrollsumma.
    const reconciled = await getPool().query(
      `UPDATE public.arsredovisning_submissions SET status = 'inkommen', idnummer = $2, uploaded_at = $3
       WHERE id = $1 RETURNING status, idnummer, uploaded_at`,
      [id, idnummer, startedAt],
    )
    expect(reconciled.rows[0].status).toBe('inkommen')
    expect(reconciled.rows[0].idnummer).toBe(idnummer)
    expect(new Date(reconciled.rows[0].uploaded_at).toISOString()).toBe(startedAt)
    await expect(
      getPool().query(`UPDATE public.arsredovisning_submissions SET idnummer = $2 WHERE id = $1`, [id, randomUUID()]),
    ).rejects.toThrow(/kan inte ändras/)
    await expect(
      getPool().query(`UPDATE public.arsredovisning_submissions SET uploaded_at = now() WHERE id = $1`, [id]),
    ).rejects.toThrow(/kan inte ändras/)
  })
})

describe('bolagsverket_avtal_acceptances', () => {
  it('is insert-once per (company, user, avtalstext version) and RLS-scoped', async () => {
    const { userId, companyId } = await seedCompany()
    const outsider = await insertAuthUser()

    await withUserContext(userId, async (client) => {
      await client.query(
        `INSERT INTO public.bolagsverket_avtal_acceptances (company_id, user_id, avtalstext_andrad)
         VALUES ($1, $2, '2017-12-06')`,
        [companyId, userId],
      )
      await expect(
        client.query(
          `INSERT INTO public.bolagsverket_avtal_acceptances (company_id, user_id, avtalstext_andrad)
           VALUES ($1, $2, '2017-12-06')`,
          [companyId, userId],
        ),
      ).rejects.toThrow(/duplicate key/)
    })

    // Outsider cannot accept on behalf of someone else's company.
    await withUserContext(outsider, async (client) => {
      await expect(
        client.query(
          `INSERT INTO public.bolagsverket_avtal_acceptances (company_id, user_id, avtalstext_andrad)
           VALUES ($1, $2, '2017-12-06')`,
          [companyId, outsider],
        ),
      ).rejects.toThrow(/row-level security/)
    })
  })
})

describe('bolagsverket_subscriptions', () => {
  it('is unique per (company, orgnr, url, environment) and RLS-scoped', async () => {
    const { userId, companyId } = await seedCompany()
    const outsider = await insertAuthUser()
    await getPool().query(
      `INSERT INTO public.bolagsverket_subscriptions
         (company_id, user_id, orgnr, url, auth_secret, environment, expires_at)
       VALUES ($1, $2, '5560001111', 'https://example.test/hook', 's3cret', 'test', now() + interval '6 months')`,
      [companyId, userId],
    )
    await expect(
      getPool().query(
        `INSERT INTO public.bolagsverket_subscriptions
           (company_id, user_id, orgnr, url, auth_secret, environment, expires_at)
         VALUES ($1, $2, '5560001111', 'https://example.test/hook', 'other', 'test', now() + interval '6 months')`,
        [companyId, userId],
      ),
    ).rejects.toThrow(/duplicate key/)

    const visible = await withUserContext(outsider, async (client) => {
      const res = await client.query(
        `SELECT id FROM public.bolagsverket_subscriptions WHERE company_id = $1`,
        [companyId],
      )
      return res.rowCount
    })
    expect(visible).toBe(0)
  })
})
