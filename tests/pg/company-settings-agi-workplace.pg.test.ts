/**
 * pg-real tests for 20261211152913_company_settings_agi_workplace.sql (the
 * company's tjänsteställe for the arbetsgivardeklaration, fält 245 and 246,
 * for an employee without an answer of their own).
 *
 * The settings door refuses a malformed or half address first
 * (lib/api/schemas.ts UpdateSettingsSchema); the CHECKs are the backstop for
 * a direct write.
 *
 * Verifies:
 *   - a company states no tjänsteställe by default;
 *   - street and ort are stored together, never one alone (S_186, S_187);
 *   - each is trimmed, 1 to 50 characters, without < or > (TEXT50).
 */
import { describe, it, expect } from 'vitest'
import { getPool } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'

interface PgError extends Error {
  code?: string
  constraint?: string
}

async function seedCompany(): Promise<string> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type)
     VALUES ($1, $2, 'aktiebolag')`,
    [userId, companyId],
  )
  return companyId
}

async function update(companyId: string, set: string, values: unknown[]): Promise<void> {
  await getPool().query(`UPDATE public.company_settings SET ${set} WHERE company_id = $1`, [companyId, ...values])
}

async function captureError(promise: Promise<unknown>): Promise<PgError> {
  try {
    await promise
  } catch (err) {
    return err as PgError
  }
  throw new Error('expected the statement to be rejected')
}

describe('company_settings agi workplace', () => {
  it('states nothing by default, and stores a street with its ort', async () => {
    const companyId = await seedCompany()
    const read = async () =>
      (await getPool().query('SELECT agi_workplace_street, agi_workplace_city FROM public.company_settings WHERE company_id = $1', [companyId])).rows[0]
    expect(await read()).toEqual({ agi_workplace_street: null, agi_workplace_city: null })

    await update(companyId, 'agi_workplace_street = $2, agi_workplace_city = $3', ['Storgatan 1', 'Sundsvall'])
    expect(await read()).toEqual({ agi_workplace_street: 'Storgatan 1', agi_workplace_city: 'Sundsvall' })

    await update(companyId, 'agi_workplace_street = NULL, agi_workplace_city = NULL', [])
    expect(await read()).toEqual({ agi_workplace_street: null, agi_workplace_city: null })
  })

  it('refuses a street without its ort, and an ort without its street (S_186, S_187)', async () => {
    const companyId = await seedCompany()
    const streetOnly = await captureError(update(companyId, 'agi_workplace_street = $2', ['Storgatan 1']))
    expect(streetOnly.code).toBe('23514')
    expect(streetOnly.constraint).toBe('company_settings_agi_workplace_both_or_neither_check')
    const cityOnly = await captureError(update(companyId, 'agi_workplace_city = $2', ['Sundsvall']))
    expect(cityOnly.constraint).toBe('company_settings_agi_workplace_both_or_neither_check')
  })

  it('refuses what TEXT50 cannot hold: untrimmed, empty, over 50 characters, < or >', async () => {
    const companyId = await seedCompany()
    for (const [street, constraint] of [
      [' Storgatan 1', 'company_settings_agi_workplace_street_format_check'],
      ['', 'company_settings_agi_workplace_street_format_check'],
      ['x'.repeat(51), 'company_settings_agi_workplace_street_format_check'],
      ['Storgatan <1>', 'company_settings_agi_workplace_street_format_check'],
    ] as const) {
      const error = await captureError(update(companyId, 'agi_workplace_street = $2, agi_workplace_city = $3', [street, 'Sundsvall']))
      expect(error.code).toBe('23514')
      expect(error.constraint).toBe(constraint)
    }
    const city = await captureError(update(companyId, 'agi_workplace_street = $2, agi_workplace_city = $3', ['Storgatan 1', 'x'.repeat(51)]))
    expect(city.constraint).toBe('company_settings_agi_workplace_city_format_check')
  })
})
