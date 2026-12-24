import { beforeAll, describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany, insertPostedJournalEntry, insertTransaction } from './fixtures'

/**
 * A milersättning verifikat is backed by the körjournal trips booked onto it
 * (migration 20261224024500).
 *
 * Booking the körjournal posts one 'manual' verifikat for the period and
 * stamps each trip booked with its id; those rows are its underlag (BFL 5 kap
 * 6 § and 7 §), frozen while the verifikat stands (20260807113215). Every
 * missing-underlag surface read only documents, waivers and invoice links, so
 * the verifikat warned "Underlag saknas". Only a BOOKED trip of the SAME
 * company backs a verifikat: a draft trip or another company's trip backs
 * nothing.
 *
 * Every surface reaches the same verdict: the dashboard badge
 * (verifikat_without_documents), the verifikat list's filter
 * (list_verifikat_missing_underlag) and the bank rows
 * (transactions_without_documents).
 */

async function verifikatSurface(companyId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ r: { ok: boolean; verifikat?: { journal_entry_id: string }[] } }>(
    `SELECT public.verifikat_without_documents($1, NULL, 0, 100, 0) AS r`,
    [companyId],
  )
  expect(rows[0].r.ok).toBe(true)
  return (rows[0].r.verifikat ?? []).map((v) => v.journal_entry_id).sort()
}

async function missingListIds(companyId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ r: { ok: boolean; ids: string[] } }>(
    `SELECT public.list_verifikat_missing_underlag($1, p_limit => 1000) AS r`,
    [companyId],
  )
  expect(rows[0].r.ok).toBe(true)
  return [...rows[0].r.ids].sort()
}

async function transactionsSurface(companyId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ r: { ok: boolean; transactions?: { journal_entry_id: string }[] } }>(
    `SELECT public.transactions_without_documents($1, NULL, 100, 0) AS r`,
    [companyId],
  )
  expect(rows[0].r.ok).toBe(true)
  return (rows[0].r.transactions ?? []).map((t) => t.journal_entry_id).sort()
}

describe('a milersättning verifikat is backed by its booked körjournal trips', () => {
  let userId: string
  let companyId: string
  let fiscalPeriodId: string
  let other: { userId: string; companyId: string; fiscalPeriodId: string }
  let voucher = 0

  /** A posted milersättning verifikat, as bookMileagePeriod writes it, with the bank row of its payout. */
  const mileageEntry = async () => {
    voucher += 1
    const day = `2026-11-${String(voucher).padStart(2, '0')}`
    const id = await insertPostedJournalEntry({
      userId,
      companyId,
      fiscalPeriodId,
      voucherNumber: voucher,
      entryDate: day,
      description: `Milersättning ${voucher}`,
      sourceType: 'manual',
      lines: [
        { accountNumber: '7331', debitAmount: voucher * 100, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: voucher * 100 },
      ],
    })
    await insertTransaction({ userId, companyId, journalEntryId: id, date: day, amount: -voucher * 100 })
    return id
  }

  const trip = (params: { companyId: string; userId: string; status: 'draft' | 'booked'; journalEntryId: string | null }) =>
    getPool().query(
      `INSERT INTO public.mileage_trips
         (company_id, user_id, trip_date, distance_km, from_location, to_location, purpose, status, journal_entry_id)
       VALUES ($1, $2, '2026-11-05', 300, 'Kontoret', 'Kunden', 'Kundbesök', $3, $4)`,
      [params.companyId, params.userId, params.status, params.journalEntryId],
    )

  // Covered: two booked trips of the company link to it.
  let booked: string
  // Not covered: no trips, only a draft trip, or another company's trip.
  let bare: string
  let draftOnly: string
  let otherCompanys: string

  beforeAll(async () => {
    const s = await seedCompany()
    userId = s.userId
    companyId = s.companyId
    fiscalPeriodId = s.fiscalPeriodId
    other = await seedCompany()

    booked = await mileageEntry()
    await trip({ companyId, userId, status: 'booked', journalEntryId: booked })
    await trip({ companyId, userId, status: 'booked', journalEntryId: booked })

    bare = await mileageEntry()

    draftOnly = await mileageEntry()
    await trip({ companyId, userId, status: 'draft', journalEntryId: draftOnly })

    otherCompanys = await mileageEntry()
    await trip({ companyId: other.companyId, userId: other.userId, status: 'booked', journalEntryId: otherCompanys })
  })

  it('the dashboard badge leaves out the verifikat its booked trips back', async () => {
    expect(await verifikatSurface(companyId)).toEqual([bare, draftOnly, otherCompanys].sort())
  })

  it('the verifikat list filter finds the same set as the badge', async () => {
    expect(await missingListIds(companyId)).toEqual([bare, draftOnly, otherCompanys].sort())
  })

  it('the bank rows find the same set as the badge', async () => {
    expect(await transactionsSurface(companyId)).toEqual([bare, draftOnly, otherCompanys].sort())
  })
})
