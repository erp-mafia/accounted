/**
 * The årsredovisning signer roster over a real PostgREST and Postgres: the
 * services behind the dashboard routes, v1 and the MCP tools
 * (lib/bokslut/arsredovisning/workflow-service.ts), with the lock they feed
 * (create_annual_report_version_with_signatures).
 *
 * One roster, shown and bound: what the list door answers is what the next
 * lock binds. The database keeps the rule (migration 20261208205500); here
 * the doors' own calls reach it the way they do in the app: an insert that
 * answers its row while the locked roster is copied in beside it, and the two
 * functions a removal and its dry run call by name.
 */
import { describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createServiceClient: () => createToolPgClient() }
})

import {
  addArsredovisningSignatory,
  listArsredovisningSignatories,
  recordArsredovisningSignature,
  removeArsredovisningSignatory,
} from '@/lib/bokslut/arsredovisning/workflow-service'

type Company = Awaited<ReturnType<typeof seedCompany>>

function context(company: Company) {
  return { supabase: createToolPgClient(), companyId: company.companyId, userId: company.userId, log: createLogger('tool-pg') }
}

/** The roster as the list door answers it. */
async function roster(company: Company) {
  const outcome = await listArsredovisningSignatories(context(company), company.fiscalPeriodId)
  if (!outcome.ok || outcome.dryRun) throw new Error('the roster was not answered')
  return outcome.data
}

const names = (slots: Array<{ signer_name: string }>) => slots.map((slot) => slot.signer_name)

async function add(company: Company, role: 'Styrelseledamot' | 'VD', signerName: string) {
  return addArsredovisningSignatory(context(company), company.fiscalPeriodId, { role, signer_name: signerName }, { dryRun: false })
}

/**
 * Confirm the roster and lock a version of it, as the finalize door does,
 * with stand-in content. The lock answers only the service role, which it
 * reads through auth.role(): this harness's image reads that from a setting
 * PostgREST no longer sends, so the lock runs as the service role the pg
 * harness sets up. Every roster read and write below goes through PostgREST.
 */
async function lock(company: Company, hash: string): Promise<string> {
  const confirmed = await getPool().query<{ signer_roster_confirmed_at: string }>(
    `INSERT INTO public.annual_report_profiles
       (company_id, fiscal_period_id, user_id, is_in_liquidation, signer_roster_confirmed_at)
     VALUES ($1, $2, $3, false, now())
     ON CONFLICT (company_id, fiscal_period_id) DO UPDATE
     SET signer_roster_confirmed_at = now()
     RETURNING signer_roster_confirmed_at::text`,
    [company.companyId, company.fiscalPeriodId, company.userId],
  )
  const reportData = {
    accounting_framework: 'k2',
    fiscal_period: { id: company.fiscalPeriodId, period_start: '2025-01-01', period_end: '2025-12-31' },
  }
  const validationSummary = {
    stage: 'signing',
    ok: true,
    error_count: 0,
    warning_count: 0,
    issues: [],
    profile: {
      company_id: company.companyId,
      fiscal_period_id: company.fiscalPeriodId,
      signer_roster_confirmed_at: confirmed.rows[0].signer_roster_confirmed_at,
    },
    disclosures: {},
    eligibility: {},
  }
  return runAsServiceRole(async (pg) => {
    const version = await pg.query<{ id: string }>(
      `SELECT id
       FROM public.create_annual_report_version_with_signatures(
         $1, $2, '1.0', 'k2', 'ready_for_signature', $3::jsonb, $4::jsonb, $5, '2024-09-12',
         'k2-ab-risbs-2024-09-12', $6::jsonb, $7
       )`,
      [
        company.companyId,
        company.fiscalPeriodId,
        JSON.stringify(reportData),
        JSON.stringify({ entryPointId: 'k2-ab-risbs-2024-09-12' }),
        hash.repeat(64),
        JSON.stringify(validationSummary),
        company.userId,
      ],
    )
    return version.rows[0].id
  })
}

/** Every column of the slots a version has bound: what a roster change must leave alone. */
async function boundSlots(versionId: string): Promise<unknown[]> {
  const { rows } = await getPool().query<{ slot: unknown }>(
    `SELECT to_jsonb(request) AS slot
     FROM public.arsredovisning_signature_requests request
     WHERE request.annual_report_version_id = $1
     ORDER BY request.id`,
    [versionId],
  )
  return rows.map((row) => row.slot)
}

describe('årsredovisning signer roster: one roster, shown and bound', () => {
  it('shows and binds everyone when a signer is added after a lock', async () => {
    const company = await seedCompany()
    expect((await add(company, 'Styrelseledamot', 'Anna Andersson')).ok).toBe(true)
    expect((await add(company, 'VD', 'Erik Eriksson')).ok).toBe(true)
    const first = await lock(company, 'a')
    const locked = await boundSlots(first)
    expect((await roster(company)).map((slot) => slot.annual_report_version_id)).toEqual([first, first])

    // The door answers the slot it added; the locked roster was copied in beside it.
    const added = await add(company, 'Styrelseledamot', 'Carl Carlsson')
    expect(added).toMatchObject({ ok: true, data: { signer_name: 'Carl Carlsson', annual_report_version_id: null } })
    const shown = await roster(company)
    expect(names(shown)).toEqual(['Anna Andersson', 'Erik Eriksson', 'Carl Carlsson'])
    expect(shown.every((slot) => slot.annual_report_version_id === null && slot.status === 'pending')).toBe(true)

    // A person on the roster is on it once, however the name is typed.
    expect(await add(company, 'Styrelseledamot', ' anna ANDERSSON ')).toMatchObject({
      ok: false,
      code: 'ARSREDOVISNING_SIGNER_ALREADY_EXISTS',
    })
    expect(await roster(company)).toHaveLength(3)

    const second = await lock(company, 'b')
    const bound = await roster(company)
    expect(names(bound)).toEqual(['Anna Andersson', 'Erik Eriksson', 'Carl Carlsson'])
    expect(bound.every((slot) => slot.annual_report_version_id === second)).toBe(true)
    expect(await boundSlots(first)).toEqual(locked)

    // Nothing has changed since that lock: the roster is the locked version's, and it holds Carl.
    expect(await add(company, 'Styrelseledamot', 'Carl Carlsson')).toMatchObject({
      ok: false,
      code: 'ARSREDOVISNING_SIGNER_ALREADY_EXISTS',
    })
  })

  it('takes a signer a locked version has bound off the next roster, and leaves the version as it is', async () => {
    const company = await seedCompany()
    for (const name of ['Anna Andersson', 'Carl Carlsson']) await add(company, 'Styrelseledamot', name)
    await add(company, 'VD', 'Erik Eriksson')
    const first = await lock(company, 'a')
    const locked = await boundSlots(first)
    const carl = (await roster(company)).find((slot) => slot.signer_name === 'Carl Carlsson')!
    expect(carl.annual_report_version_id).toBe(first)

    // The dry run names the person and writes nothing.
    const preview = await removeArsredovisningSignatory(context(company), company.fiscalPeriodId, carl.id, { dryRun: true })
    expect(preview).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { signature_id: carl.id, role: 'Styrelseledamot', signer_name: 'Carl Carlsson' },
    })
    expect((await roster(company)).map((slot) => slot.annual_report_version_id)).toEqual([first, first, first])

    expect(await removeArsredovisningSignatory(context(company), company.fiscalPeriodId, carl.id, { dryRun: false })).toEqual({
      ok: true,
      data: { signature_id: carl.id, deleted: true },
    })
    const shown = await roster(company)
    expect(names(shown)).toEqual(['Anna Andersson', 'Erik Eriksson'])
    expect(shown.every((slot) => slot.annual_report_version_id === null)).toBe(true)
    expect(await boundSlots(first)).toEqual(locked)

    // Off the roster already: the same slot removes nothing more.
    expect(await removeArsredovisningSignatory(context(company), company.fiscalPeriodId, carl.id, { dryRun: false })).toMatchObject({
      ok: false,
      code: 'ARSREDOVISNING_SIGNER_ROSTER_LOCKED',
    })

    // Added back as he was: the roster is the locked version's again, and the door answers his slot there.
    const back = await add(company, 'Styrelseledamot', 'Carl Carlsson')
    expect(back).toMatchObject({ ok: true, data: { id: carl.id, annual_report_version_id: first } })
    expect(back.ok && !back.dryRun && back.created).toBeFalsy()
    expect((await roster(company)).map((slot) => slot.annual_report_version_id)).toEqual([first, first, first])
    // And removed once more, for the lock below.
    expect(await removeArsredovisningSignatory(context(company), company.fiscalPeriodId, carl.id, { dryRun: false })).toMatchObject({
      ok: true,
    })

    const second = await lock(company, 'b')
    expect(names(await roster(company))).toEqual(['Anna Andersson', 'Erik Eriksson'])
    expect((await boundSlots(second)).length).toBe(2)
    expect(await boundSlots(first)).toEqual(locked)
  })

  it('records a signature only on a slot the version has bound, and removing the added signer is the undo', async () => {
    const company = await seedCompany()
    await add(company, 'Styrelseledamot', 'Anna Andersson')
    await add(company, 'VD', 'Erik Eriksson')
    const first = await lock(company, 'a')
    const lockedAnna = (await roster(company)).find((slot) => slot.signer_name === 'Anna Andersson')!
    const signed = {
      status: 'signed' as const,
      annual_report_version_id: first,
      signing_method: 'paper_original' as const,
      evidence_reference: 'archive:AR-1',
    }

    await add(company, 'Styrelseledamot', 'Carl Carlsson')
    const changed = await roster(company)
    const copiedAnna = changed.find((slot) => slot.signer_name === 'Anna Andersson')!
    const carl = changed.find((slot) => slot.signer_name === 'Carl Carlsson')!
    expect(copiedAnna.id).not.toBe(lockedAnna.id)

    // The unbound slots are the roster of the next lock: a signature moves none of them to the locked version.
    for (const slot of [copiedAnna, carl]) {
      expect(
        await recordArsredovisningSignature(context(company), company.fiscalPeriodId, slot.id, signed, { dryRun: false }),
      ).toMatchObject({ ok: false, code: 'ARSREDOVISNING_SIGNER_ROSTER_CHANGED' })
    }
    expect(await boundSlots(first)).toHaveLength(2)

    // The slot the version has bound still takes its signature.
    expect(
      await recordArsredovisningSignature(context(company), company.fiscalPeriodId, lockedAnna.id, signed, { dryRun: false }),
    ).toMatchObject({ ok: true, data: { id: lockedAnna.id, status: 'signed', annual_report_version_id: first } })

    // The signer added after the lock is removed again: the roster is the locked version's, signature and all.
    expect(await removeArsredovisningSignatory(context(company), company.fiscalPeriodId, carl.id, { dryRun: false })).toMatchObject({
      ok: true,
    })
    const back = await roster(company)
    expect(back.map((slot) => [slot.signer_name, slot.status, slot.annual_report_version_id])).toEqual([
      ['Anna Andersson', 'signed', first],
      ['Erik Eriksson', 'pending', first],
    ])
  })

  it('records the board of one version in one medium: paper or electronic, not both (ÅRL 2 kap. 5 och 7 §§)', async () => {
    const company = await seedCompany()
    await add(company, 'Styrelseledamot', 'Anna Andersson')
    await add(company, 'VD', 'Erik Eriksson')
    const version = await lock(company, 'a')
    const slots = await roster(company)
    const anna = slots.find((slot) => slot.signer_name === 'Anna Andersson')!
    const erik = slots.find((slot) => slot.signer_name === 'Erik Eriksson')!
    const paper = {
      status: 'signed' as const,
      annual_report_version_id: version,
      signing_method: 'paper_original' as const,
      evidence_reference: 'archive:AR-1',
    }
    const electronic = { ...paper, signing_method: 'advanced_e_signature' as const, evidence_reference: 'receipt:esign-1' }

    expect(
      await recordArsredovisningSignature(context(company), company.fiscalPeriodId, anna.id, paper, { dryRun: false }),
    ).toMatchObject({ ok: true, data: { status: 'signed', signing_method: 'paper_original' } })

    // Anna signed the paper original: an e-signature for Erik is refused, dry run or not, and his slot stays pending.
    for (const dryRun of [true, false]) {
      expect(
        await recordArsredovisningSignature(context(company), company.fiscalPeriodId, erik.id, electronic, { dryRun }),
      ).toMatchObject({ ok: false, code: 'ARSREDOVISNING_BOARD_MEDIUM_MIXED' })
    }
    expect((await roster(company)).find((slot) => slot.id === erik.id)).toMatchObject({ status: 'pending', signing_method: null })

    // On the same paper original his signature is recorded.
    expect(
      await recordArsredovisningSignature(context(company), company.fiscalPeriodId, erik.id, paper, { dryRun: false }),
    ).toMatchObject({ ok: true, data: { status: 'signed', signing_method: 'paper_original' } })
  })

  it('records a decline only on a slot a version has bound: the locked signers stay on the roster the next lock binds', async () => {
    const company = await seedCompany()
    await add(company, 'Styrelseledamot', 'Anna Andersson')
    await add(company, 'Styrelseledamot', 'Bo Bengtsson')
    const first = await lock(company, 'a')
    const lockedBo = (await roster(company)).find((slot) => slot.signer_name === 'Bo Bengtsson')!

    await add(company, 'Styrelseledamot', 'Carl Carlsson')
    const copiedBo = (await roster(company)).find((slot) => slot.signer_name === 'Bo Bengtsson')!
    expect(copiedBo.annual_report_version_id).toBeNull()

    // Bo's decline recorded on the copy the roster shows would take him off
    // the next roster: refused, dry run or not, and nothing changes.
    for (const dryRun of [true, false]) {
      expect(
        await recordArsredovisningSignature(context(company), company.fiscalPeriodId, copiedBo.id, { status: 'declined' }, { dryRun }),
      ).toMatchObject({ ok: false, code: 'ARSREDOVISNING_SIGNER_ROSTER_CHANGED' })
    }
    const shown = await roster(company)
    expect(names(shown)).toEqual(['Anna Andersson', 'Bo Bengtsson', 'Carl Carlsson'])
    expect(shown.every((slot) => slot.status === 'pending')).toBe(true)

    // On the locked version's own slot the decline is recorded.
    expect(
      await recordArsredovisningSignature(context(company), company.fiscalPeriodId, lockedBo.id, { status: 'declined' }, { dryRun: false }),
    ).toMatchObject({ ok: true, data: { id: lockedBo.id, status: 'declined', annual_report_version_id: first } })
    expect(names(await roster(company))).toEqual(['Anna Andersson', 'Bo Bengtsson', 'Carl Carlsson'])

    // The next lock binds all three, Bo included.
    const second = await lock(company, 'b')
    const bound = await roster(company)
    expect(names(bound)).toEqual(['Anna Andersson', 'Bo Bengtsson', 'Carl Carlsson'])
    expect(bound.every((slot) => slot.annual_report_version_id === second)).toBe(true)
  })
})
