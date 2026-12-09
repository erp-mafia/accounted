import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { insertPostedJournalEntry, type PostedJournalEntryLine } from '@/tests/pg/fixtures'
import { insertSupplierInvoice, seedCashCompany, type CashCompany } from '@/tests/pg/kontantmetod-carry-fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20261208200000_delete_correction_releases_registration.
 *
 * A supplier invoice names its registration verifikat in
 * registration_journal_entry_id. A storno of the registration, or of a
 * correction of it, clears the pointer (the reversal hook,
 * lib/supplier-invoices/registration-reversal.ts): the invoice reads not
 * booked and Bokför books it again. correctEntry moves the pointer to the
 * correction.
 *
 * Deleting that correction as the last voucher in its series handed the
 * pointer back to the original while the original's storno still stood: the
 * invoice named a reversed verifikat, so Ta bort refused it as booked and
 * Bokför refused it as already booked, and once another voucher took the
 * series the storno could not be deleted either. Pinned here:
 *  - deleting the correction of a registration whose storno stands clears
 *    the pointer, as a storno of it does, and names the invoice in the audit
 *    snapshot (released_supplier_invoice_ids);
 *  - deleting that storno too posts the registration again and the invoice
 *    names it again (the storno branch's restore, unchanged);
 *  - a storno of a correction of a registration: deleting it posts the
 *    correction again and the invoice names it again, found through the
 *    chain's root;
 *  - a whole chain (a correction of a correction) undone voucher by voucher;
 *  - deleting a storno is refused while the invoice is booked on another
 *    verifikat that stands (Bokför after the pointer was cleared): posting
 *    the original again would book the purchase twice. An invoice naming a
 *    verifikat that no longer stands does not refuse it.
 * Left as before: a correction whose original is posted hands the pointer
 * back, and so does a correction of a registration booked from another
 * invoice than the one naming the correction (only the invoice the chain's
 * root names can be handed back later). A correction of a verifikat that is
 * not a registration hands the pointer back to its reversed original, as a
 * storno of such a verifikat leaves it
 * (delete-last-voucher-correction-pointers.pg.test.ts).
 *
 * The verifikat are written the way correctEntry and reverseEntry leave
 * them; only delete_last_voucher runs as the signed-in owner.
 */

type Queryable = Pick<PoolClient, 'query'>

const REGISTRATION_LINES: PostedJournalEntryLine[] = [
  { accountNumber: '4010', debitAmount: 400, creditAmount: 0 },
  { accountNumber: '2641', debitAmount: 100, creditAmount: 0 },
  { accountNumber: '2440', debitAmount: 0, creditAmount: 500 },
]

async function entryStatus(id: string, db: Queryable): Promise<string | null> {
  const { rows } = await db.query<{ status: string }>(`SELECT status FROM public.journal_entries WHERE id = $1`, [id])
  return rows[0]?.status ?? null
}

/** Storno of a posted entry as the engine leaves it: swapped lines, posted, original reversed. */
async function stornoOf(company: CashCompany, originalId: string, voucherNumber: number): Promise<string> {
  const id = randomUUID()
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, reverses_id, status, bank_booking_context)
       VALUES ($1, $2, $3, $4, $5, 'A', '2026-06-01', 'Storno', 'storno', $6, 'draft', '[]'::jsonb)`,
      [id, company.userId, company.companyId, company.fiscalPeriodId, voucherNumber, originalId],
    )
    await client.query(
      `INSERT INTO public.journal_entry_lines
         (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
       SELECT $1, account_number, credit_amount, debit_amount, currency, sort_order
         FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
      [id, originalId],
    )
    await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
    await client.query(
      `UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`,
      [originalId, id],
    )
    await client.query('COMMIT')
    return id
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** The corrected verifikat correctEntry posts: source_type 'correction', no source_id, correction_of_id. */
async function correctionOf(company: CashCompany, originalId: string, voucherNumber: number): Promise<string> {
  const id = randomUUID()
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, correction_of_id, status, bank_booking_context)
       VALUES ($1, $2, $3, $4, $5, 'A', '2026-06-01', 'Correction', 'correction', $6, 'draft', '[]'::jsonb)`,
      [id, company.userId, company.companyId, company.fiscalPeriodId, voucherNumber, originalId],
    )
    await client.query(
      `INSERT INTO public.journal_entry_lines
         (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
       VALUES ($1, '4010', 480, 0, 'SEK', 0), ($1, '2641', 120, 0, 'SEK', 1), ($1, '2440', 0, 600, 'SEK', 2)`,
      [id],
    )
    await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
    await client.query('COMMIT')
    return id
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function setRegistrationPointer(invoiceId: string, entryId: string | null): Promise<void> {
  await getPool().query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $2 WHERE id = $1`, [
    invoiceId,
    entryId,
  ])
}

async function registrationPointer(invoiceId: string, db: Queryable): Promise<string | null> {
  const { rows } = await db.query<{ pointer: string | null }>(
    `SELECT registration_journal_entry_id AS pointer FROM public.supplier_invoices WHERE id = $1`,
    [invoiceId],
  )
  return rows[0]?.pointer ?? null
}

/** register_effects of the audit snapshot delete_last_voucher wrote for the entry. */
async function registerEffects(entryId: string, db: Queryable): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query<{ effects: Record<string, unknown> | null }>(
    `SELECT old_state -> 'register_effects' AS effects
       FROM public.audit_log
      WHERE record_id = $1 AND action = 'DELETE' AND table_name = 'journal_entries'
        AND old_state ? 'register_effects'`,
    [entryId],
  )
  return rows[0]?.effects ?? null
}

function deleteLast(db: Queryable, companyId: string, entryId: string) {
  return db.query(`SELECT public.delete_last_voucher($1::uuid, $2::uuid)`, [companyId, entryId])
}

/** A supplier invoice and its registration A1 (source_id = the invoice), the invoice naming it. */
async function registeredInvoice() {
  const company = await seedCashCompany('accrual')
  const invoiceId = await insertSupplierInvoice(company)
  const registrationId = await insertPostedJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    voucherNumber: 1,
    sourceType: 'supplier_invoice_registered',
    sourceId: invoiceId,
    lines: REGISTRATION_LINES,
  })
  await setRegistrationPointer(invoiceId, registrationId)
  return { company, invoiceId, registrationId }
}

/** correctEntry on the registration: storno A2, correction A3, the invoice moved to A3. */
async function correctedRegistration() {
  const registered = await registeredInvoice()
  const { company, invoiceId, registrationId } = registered
  const stornoId = await stornoOf(company, registrationId, 2)
  const correctionId = await correctionOf(company, registrationId, 3)
  await setRegistrationPointer(invoiceId, correctionId)
  return { ...registered, stornoId, correctionId }
}

const REBOOKED_REFUSAL = /leverantörsfakturan som det makulerade verifikatet bokade är bokförd igen/

/** Bokför after the pointer was cleared: a new registration of the invoice, in series B. */
function rebooking(company: CashCompany, invoiceId: string): Promise<string> {
  return insertPostedJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    voucherSeries: 'B',
    voucherNumber: 1,
    sourceType: 'supplier_invoice_registered',
    sourceId: invoiceId,
    lines: REGISTRATION_LINES,
  })
}

describe('delete_last_voucher on a correction of a registration whose storno stands', () => {
  it('clears the invoice pointer and names the invoice in the audit snapshot', async () => {
    const { company, invoiceId, registrationId, stornoId, correctionId } = await correctedRegistration()

    const result = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, correctionId)
      await c.query('RESET ROLE')
      return {
        pointer: await registrationPointer(invoiceId, c),
        registration: await entryStatus(registrationId, c),
        storno: await entryStatus(stornoId, c),
        released: (await registerEffects(correctionId, c))?.released_supplier_invoice_ids ?? null,
      }
    })

    expect(result).toEqual({ pointer: null, registration: 'reversed', storno: 'posted', released: [invoiceId] })
  })

  it('names the registration again once the storno is deleted too', async () => {
    const { company, invoiceId, registrationId, stornoId, correctionId } = await correctedRegistration()

    const result = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, correctionId)
      await deleteLast(c, company.companyId, stornoId)
      await c.query('RESET ROLE')
      return {
        pointer: await registrationPointer(invoiceId, c),
        registration: await entryStatus(registrationId, c),
      }
    })

    expect(result).toEqual({ pointer: registrationId, registration: 'posted' })
  })
})

describe('delete_last_voucher on a correction the release does not apply to', () => {
  it('hands the pointer back to a registration that is posted, as before', async () => {
    // No flow leaves an invoice naming the correction of a posted
    // registration today (a storno moved out of a locked year moves no
    // pointer); pinned so a posted original keeps its invoice.
    const { company, invoiceId, registrationId } = await registeredInvoice()
    const correctionId = await correctionOf(company, registrationId, 2)
    await setRegistrationPointer(invoiceId, correctionId)

    const result = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, correctionId)
      await c.query('RESET ROLE')
      return {
        pointer: await registrationPointer(invoiceId, c),
        released: (await registerEffects(correctionId, c))?.released_supplier_invoice_ids ?? null,
      }
    })

    expect(result).toEqual({ pointer: registrationId, released: null })
  })

  it('hands back an invoice the registration was not booked from, as before', async () => {
    const { company, invoiceId, registrationId, correctionId } = await correctedRegistration()
    const otherInvoiceId = await insertSupplierInvoice(company)
    await setRegistrationPointer(otherInvoiceId, correctionId)

    const result = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, correctionId)
      await c.query('RESET ROLE')
      return {
        other: await registrationPointer(otherInvoiceId, c),
        own: await registrationPointer(invoiceId, c),
        released: (await registerEffects(correctionId, c))?.released_supplier_invoice_ids ?? null,
      }
    })

    // Only the invoice the registration was booked from is released.
    expect(result).toEqual({ other: registrationId, own: null, released: [invoiceId] })
  })
})

describe('delete_last_voucher on a storno of a correction of a registration', () => {
  it('names the correction on the invoice again and names the invoice in the audit snapshot', async () => {
    const { company, invoiceId, correctionId } = await correctedRegistration()
    const secondStornoId = await stornoOf(company, correctionId, 4)
    // The reversal hook follows the correction to its registration and clears the pointer.
    await setRegistrationPointer(invoiceId, null)

    const result = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, secondStornoId)
      await c.query('RESET ROLE')
      return {
        pointer: await registrationPointer(invoiceId, c),
        correction: await entryStatus(correctionId, c),
        reanchored: (await registerEffects(secondStornoId, c))?.reanchored_supplier_invoice_id ?? null,
      }
    })

    expect(result).toEqual({ pointer: correctionId, correction: 'posted', reanchored: invoiceId })
  })

  it('is refused while the invoice is booked on another registration since', async () => {
    const { company, invoiceId, correctionId } = await correctedRegistration()
    const secondStornoId = await stornoOf(company, correctionId, 4)
    await setRegistrationPointer(invoiceId, await rebooking(company, invoiceId))

    await expect(
      withUserContext(company.userId, (c) => deleteLast(c, company.companyId, secondStornoId)),
    ).rejects.toThrow(REBOOKED_REFUSAL)
  })
})

describe('delete_last_voucher on a storno of a registration whose invoice was booked again', () => {
  it('is refused after the correction was deleted and Bokför booked the invoice again', async () => {
    const { company, invoiceId, stornoId, correctionId } = await correctedRegistration()
    const rebookedId = await rebooking(company, invoiceId)

    await expect(
      withUserContext(company.userId, async (c) => {
        await deleteLast(c, company.companyId, correctionId)
        // Bokför on the invoice the delete left without a registration.
        await c.query('RESET ROLE')
        await c.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $2 WHERE id = $1`, [
          invoiceId,
          rebookedId,
        ])
        await c.query('SET LOCAL ROLE authenticated')
        await deleteLast(c, company.companyId, stornoId)
      }),
    ).rejects.toThrow(REBOOKED_REFUSAL)
  })

  it('goes through while the invoice names a verifikat that no longer stands', async () => {
    const { company, invoiceId, registrationId, correctionId } = await correctedRegistration()
    const secondStornoId = await stornoOf(company, correctionId, 4)
    // The invoice names the reversed registration A1, not A3 that the storno reverses.
    await setRegistrationPointer(invoiceId, registrationId)

    const result = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, secondStornoId)
      await c.query('RESET ROLE')
      return { pointer: await registrationPointer(invoiceId, c), correction: await entryStatus(correctionId, c) }
    })

    expect(result).toEqual({ pointer: registrationId, correction: 'posted' })
  })
})

describe('delete_last_voucher undoing a correction of a correction of a registration', () => {
  it('leaves the invoice naming the verifikat that stands after each delete', async () => {
    // A1 registration, A2 storno of A1, A3 correction of A1, A4 storno of A3,
    // A5 correction of A3: the invoice names A5.
    const { company, invoiceId, registrationId, stornoId, correctionId } = await correctedRegistration()
    const secondStornoId = await stornoOf(company, correctionId, 4)
    const secondCorrectionId = await correctionOf(company, correctionId, 5)
    await setRegistrationPointer(invoiceId, secondCorrectionId)

    const pointers = await withUserContext(company.userId, async (c) => {
      const seen: Array<string | null> = []
      for (const entryId of [secondCorrectionId, secondStornoId, correctionId, stornoId]) {
        await deleteLast(c, company.companyId, entryId)
        await c.query('RESET ROLE')
        seen.push(await registrationPointer(invoiceId, c))
        await c.query('SET LOCAL ROLE authenticated')
      }
      return seen
    })

    expect(pointers).toEqual([null, correctionId, null, registrationId])
  })
})

describe("delete_last_voucher and another company's invoice that the chain's root names", () => {
  /**
   * A1 registration of the company whose source_id names another company's
   * invoice, A2 storno of A1, A3 correction of A1. The release, the refusal
   * and the hand-back each read only the caller's company.
   */
  async function chainRootingInOtherCompany() {
    const other = await seedCashCompany('accrual')
    const otherInvoiceId = await insertSupplierInvoice(other)
    const company = await seedCashCompany('accrual')
    const registrationId = await insertPostedJournalEntry({
      userId: company.userId,
      companyId: company.companyId,
      fiscalPeriodId: company.fiscalPeriodId,
      voucherNumber: 1,
      sourceType: 'supplier_invoice_registered',
      sourceId: otherInvoiceId,
      lines: REGISTRATION_LINES,
    })
    const stornoId = await stornoOf(company, registrationId, 2)
    const correctionId = await correctionOf(company, registrationId, 3)
    return { other, otherInvoiceId, company, registrationId, stornoId, correctionId }
  }

  it('hands nothing back to it when a storno of a correction is deleted', async () => {
    const { otherInvoiceId, company, correctionId } = await chainRootingInOtherCompany()
    const secondStornoId = await stornoOf(company, correctionId, 4)

    const result = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, secondStornoId)
      await c.query('RESET ROLE')
      return {
        other: await registrationPointer(otherInvoiceId, c),
        correction: await entryStatus(correctionId, c),
        reanchored: (await registerEffects(secondStornoId, c))?.reanchored_supplier_invoice_id ?? null,
      }
    })

    expect(result).toEqual({ other: null, correction: 'posted', reanchored: null })
  })

  it('is not refused by it while it is booked on a registration of its own', async () => {
    const { other, otherInvoiceId, company, registrationId, stornoId, correctionId } =
      await chainRootingInOtherCompany()
    const otherRegistrationId = await insertPostedJournalEntry({
      userId: other.userId,
      companyId: other.companyId,
      fiscalPeriodId: other.fiscalPeriodId,
      voucherNumber: 1,
      sourceType: 'supplier_invoice_registered',
      sourceId: otherInvoiceId,
      lines: REGISTRATION_LINES,
    })
    await setRegistrationPointer(otherInvoiceId, otherRegistrationId)

    const result = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, correctionId)
      await deleteLast(c, company.companyId, stornoId)
      await c.query('RESET ROLE')
      return {
        other: await registrationPointer(otherInvoiceId, c),
        registration: await entryStatus(registrationId, c),
        released: (await registerEffects(correctionId, c))?.released_supplier_invoice_ids ?? null,
      }
    })

    expect(result).toEqual({ other: otherRegistrationId, registration: 'posted', released: null })
  })
})
