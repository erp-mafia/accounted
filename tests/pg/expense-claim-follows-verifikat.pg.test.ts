import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertCashAccount, insertPostedJournalEntry, seedCompany } from './fixtures'

// pg-real coverage for 20261219214500_expense_claim_follows_its_verifikat
// (#3547): expense_claims.liability_account follows the debt when the claim's
// verifikat is corrected, through correct_entry_lines_inline and when the
// claim is moved to a corrected verifikat; nothing is guessed when the amount
// sits on no debt account or on two; a claim a bank payment holds follows too;
// the payslip line of a run not booked yet follows; and the payout debits each
// account with what is owed there.

const AMOUNT = 399

async function seed() {
  const ctx = await seedCompany()
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     SELECT $1, $2, n, name, left(n, 1)::int, atype, nbal, true
     FROM (VALUES
       ('1930', 'Företagskonto',                        'asset',     'debit'),
       ('2820', 'Kortfristiga skulder till anställda',  'liability', 'credit'),
       ('2845', 'Kortfristig skuld, egen',              'liability', 'credit'),
       ('2893', 'Skulder till närstående personer',     'liability', 'credit'),
       ('5410', 'Förbrukningsinventarier',              'expense',   'debit')
     ) AS t(n, name, atype, nbal)`,
    [ctx.userId, ctx.companyId],
  )
  return ctx
}
type Seed = Awaited<ReturnType<typeof seed>>

let voucher = 900

async function insertEntry(
  s: Seed,
  credits: Array<[account: string, amount: number]>,
  sourceType = 'expense_claim',
  correctionOfId?: string,
) {
  const total = credits.reduce((sum, [, amount]) => sum + amount, 0)
  return insertPostedJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    entryDate: '2026-08-25',
    voucherNumber: voucher++,
    sourceType,
    correctionOfId,
    lines: [
      { accountNumber: '5410', debitAmount: total, creditAmount: 0 },
      ...credits.map(([accountNumber, creditAmount]) => ({ accountNumber, debitAmount: 0, creditAmount })),
    ],
  })
}

/** An utlägg on 2893, booked by its own verifikat. */
async function insertClaim(s: Seed, opts: { employeeId?: string; liability?: string } = {}) {
  const liability = opts.liability ?? '2893'
  const entryId = await insertEntry(s, [[liability, AMOUNT]])
  const claimId = randomUUID()
  await getPool().query(
    `INSERT INTO public.expense_claims
       (id, company_id, user_id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek,
        expense_account, liability_account, status, journal_entry_id)
     VALUES ($1, $2, $3, $4, 'Anna Andersson', 'Kvitto', '2026-08-25', $5, 0, '5410', $6, 'registered', $7)`,
    [claimId, s.companyId, s.userId, opts.employeeId ?? null, AMOUNT, liability, entryId],
  )
  return { claimId, entryId }
}

/** "Rätta verifikatet": strikes the debt line and puts the amount on the given accounts. */
async function moveDebtInline(s: Seed, entryId: string, from: string, to: Array<[account: string, amount: number]>) {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = $2`,
    [entryId, from],
  )
  await getPool().query(`SELECT public.correct_entry_lines_inline($1, $2, $3::uuid[], $4::jsonb, $5)`, [
    s.companyId,
    entryId,
    rows.map((r) => r.id),
    JSON.stringify(to.map(([account_number, credit_amount]) => ({ account_number, debit_amount: 0, credit_amount }))),
    s.userId,
  ])
}

/** Pays the claims out as a member's session and reads the payout's verifikat and batch. */
async function payOut(s: Seed, ...claimIds: string[]) {
  return withUserContext(s.userId, async (client) => {
    const { rows } = await client.query<{ r: { ok: boolean; journal_entry_id: string; batch_id: string } }>(
      `SELECT public.create_expense_payout_batch($1, $2::uuid[], '2026-08-31'::date, '1930') AS r`,
      [s.companyId, claimIds],
    )
    expect(rows[0]!.r).toMatchObject({ ok: true })
    const { rows: lines } = await client.query(
      `SELECT account_number, debit_amount::float AS debit, credit_amount::float AS credit
         FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY sort_order`,
      [rows[0]!.r.journal_entry_id],
    )
    const { rows: batch } = await client.query<{ liability_account: string | null }>(
      `SELECT liability_account FROM public.expense_payout_batches WHERE id = $1`,
      [rows[0]!.r.batch_id],
    )
    return { lines, batchAccount: batch[0]!.liability_account }
  })
}

async function accountOf(claimId: string) {
  const { rows } = await getPool().query<{ liability_account: string }>(
    `SELECT liability_account FROM public.expense_claims WHERE id = $1`,
    [claimId],
  )
  return rows[0]!.liability_account
}

async function insertEmployee(s: Seed) {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        clearing_number, bank_account_number)
     VALUES ($1, $2, $3, 'Anna', 'Andersson', $4, '0000', '2026-01-01', '8327-9', '123 456 789-0')`,
    [id, s.companyId, s.userId, `enc-${id}`],
  )
  return id
}

describe("an expense claim's debt account follows its verifikat", () => {
  it('follows a line rättelse on the same verifikat, and the payout debits the account the debt is on', async () => {
    const s = await seed()
    const { claimId, entryId } = await insertClaim(s)

    await moveDebtInline(s, entryId, '2893', [['2820', AMOUNT]])
    expect(await accountOf(claimId)).toBe('2820')

    expect(await payOut(s, claimId)).toEqual({
      lines: [
        { account_number: '2820', debit: AMOUNT, credit: 0 },
        { account_number: '1930', debit: 0, credit: AMOUNT },
      ],
      batchAccount: '2820',
    })
  })

  it('one transfer repays claims owed on two accounts: each account is debited with its own', async () => {
    const s = await seed()
    const stays = await insertClaim(s)
    const alsoStays = await insertClaim(s)
    const moved = await insertClaim(s)
    await moveDebtInline(s, moved.entryId, '2893', [['2845', AMOUNT]])

    expect(await payOut(s, stays.claimId, alsoStays.claimId, moved.claimId)).toEqual({
      lines: [
        { account_number: '2845', debit: AMOUNT, credit: 0 },
        { account_number: '2893', debit: 2 * AMOUNT, credit: 0 },
        { account_number: '1930', debit: 0, credit: 3 * AMOUNT },
      ],
      batchAccount: null,
    })
  })

  it('refuses a payout whose debt account is not active in the chart, and names it', async () => {
    const s = await seed()
    const { claimId, entryId } = await insertClaim(s)
    await moveDebtInline(s, entryId, '2893', [['2845', AMOUNT]])
    await getPool().query(`UPDATE public.chart_of_accounts SET is_active = false WHERE company_id = $1 AND account_number = '2845'`, [s.companyId])
    const { rows } = await withUserContext(s.userId, (client) =>
      client.query(`SELECT public.create_expense_payout_batch($1, $2::uuid[], '2026-08-31'::date, '1930') AS r`, [s.companyId, [claimId]]),
    )
    expect(rows[0]!.r).toEqual({ ok: false, code: 'ACCOUNT_NOT_IN_CHART', details: { account: '2845' } })
  })

  it('a claim corrected before this rule existed is paid from the account the debt is on', async () => {
    const s = await seed()
    const { claimId, entryId } = await insertClaim(s)
    await moveDebtInline(s, entryId, '2893', [['2845', AMOUNT]])
    await getPool().query(`UPDATE public.expense_claims SET liability_account = '2893' WHERE id = $1`, [claimId])

    const paid = await payOut(s, claimId)
    expect(paid.batchAccount).toBe('2845')
    expect(paid.lines).toContainEqual({ account_number: '2845', debit: AMOUNT, credit: 0 })
  })

  it('follows to a debt account registrations never use, and pays from it', async () => {
    const s = await seed()
    const { claimId, entryId } = await insertClaim(s)
    await moveDebtInline(s, entryId, '2893', [['2845', AMOUNT]])
    expect(await accountOf(claimId)).toBe('2845')

    const paid = await payOut(s, claimId)
    expect(paid.batchAccount).toBe('2845')
    expect(paid.lines).toContainEqual({ account_number: '2845', debit: AMOUNT, credit: 0 })
  })

  it("follows a claim moved to a corrected verifikat by a member's session, and back when the correction goes", async () => {
    const s = await seed()
    const { claimId, entryId } = await insertClaim(s)
    const correctedId = await insertEntry(s, [['2820', AMOUNT]], 'correction')

    await withUserContext(s.userId, async (client) => {
      const move = (to: string) =>
        client.query(
          `UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1 RETURNING liability_account, journal_entry_id`,
          [claimId, to],
        )
      expect((await move(correctedId)).rows).toEqual([{ liability_account: '2820', journal_entry_id: correctedId }])
      expect((await move(entryId)).rows).toEqual([{ liability_account: '2893', journal_entry_id: entryId }])
    })
  })

  it('guesses nothing: the amount split over two debt accounts, or on none, leaves the claim as it is', async () => {
    const s = await seed()
    const split = await insertClaim(s)
    await moveDebtInline(s, split.entryId, '2893', [['2820', 200], ['2845', AMOUNT - 200]])
    expect(await accountOf(split.claimId)).toBe('2893')

    const none = await insertClaim(s)
    await moveDebtInline(s, none.entryId, '2893', [['1930', AMOUNT]])
    expect(await accountOf(none.claimId)).toBe('2893')
  })

  // 20261230011500: the amount follows as well.
  describe('when the correction changes the amount', () => {
    const claimOf = async (claimId: string) => {
      const { rows } = await getPool().query(
        `SELECT amount_sek::float AS amount, vat_sek::float AS vat, liability_account AS account FROM public.expense_claims WHERE id = $1`,
        [claimId],
      )
      return rows[0]!
    }
    /** The whole verifikat struck and written anew: cost, moms and debt. */
    const rewrite = async (s: Seed, entryId: string, cost: number, vat: number, account = '2893') => {
      const { rows } = await getPool().query<{ id: string }>(
        `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1`,
        [entryId],
      )
      await getPool().query(`SELECT public.correct_entry_lines_inline($1, $2, $3::uuid[], $4::jsonb, $5)`, [
        s.companyId,
        entryId,
        rows.map((r) => r.id),
        JSON.stringify([
          { account_number: '5410', debit_amount: cost, credit_amount: 0 },
          ...(vat > 0 ? [{ account_number: '2641', debit_amount: vat, credit_amount: 0 }] : []),
          { account_number: account, debit_amount: 0, credit_amount: cost + vat },
        ]),
        s.userId,
      ])
    }
    const seedWithMoms = async () => {
      const s = await seed()
      await getPool().query(
        `INSERT INTO public.chart_of_accounts
           (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
         VALUES ($1, $2, '2641', 'Debiterad ingående moms', 2, 'liability', 'credit', true)
         ON CONFLICT DO NOTHING`,
        [s.userId, s.companyId],
      )
      return s
    }

    it('takes the amount, its moms and the account of a line rättelse, and the payout pays that', async () => {
      const s = await seedWithMoms()
      const { claimId, entryId } = await insertClaim(s)
      await rewrite(s, entryId, 240, 60, '2845')
      expect(await claimOf(claimId)).toEqual({ amount: 300, vat: 60, account: '2845' })

      expect((await payOut(s, claimId)).lines).toEqual([
        { account_number: '2845', debit: 300, credit: 0 },
        { account_number: '1930', debit: 0, credit: 300 },
      ])
    })

    it("takes it when a member's session moves the claim to a corrected verifikat, and gives it back", async () => {
      const s = await seed()
      const { claimId, entryId } = await insertClaim(s)
      const correctedId = await insertEntry(s, [['2893', 450]], 'correction', entryId)
      await withUserContext(s.userId, async (client) => {
        const move = async (to: string) =>
          (
            await client.query(
              `UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1 RETURNING amount_sek::float AS amount`,
              [claimId, to],
            )
          ).rows
        expect(await move(correctedId)).toEqual([{ amount: 450 }])
        expect(await move(entryId)).toEqual([{ amount: AMOUNT }])
      })
    })

    it("keeps its amount when a member's session points it at a verifikat that does not correct its own", async () => {
      const s = await seed()
      const { claimId } = await insertClaim(s)
      const otherId = await insertEntry(s, [['2893', 450]])
      await withUserContext(s.userId, async (client) => {
        const { rows } = await client.query(
          `UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1 RETURNING amount_sek::float AS amount`,
          [claimId, otherId],
        )
        expect(rows).toEqual([{ amount: AMOUNT }])
      })
    })

    it('keeps the amounts of claims that share one verifikat', async () => {
      const s = await seed()
      const shared = await insertClaim(s)
      const other = await insertClaim(s)
      await getPool().query(`UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1`, [other.claimId, shared.entryId])
      await rewrite(s, shared.entryId, 500, 0)
      expect((await claimOf(shared.claimId)).amount).toBe(AMOUNT)
      expect((await claimOf(other.claimId)).amount).toBe(AMOUNT)
    })

    it('follows an attested claim down, never up', async () => {
      const s = await seed()
      const { claimId, entryId } = await insertClaim(s)
      await getPool().query(
        `INSERT INTO public.expense_claim_attestations (company_id, expense_claim_id, user_id, decision) VALUES ($1, $2, $3, 'approved')`,
        [s.companyId, claimId, s.userId],
      )
      await rewrite(s, entryId, 500, 0)
      expect((await claimOf(claimId)).amount).toBe(AMOUNT)
      await rewrite(s, entryId, 100, 0)
      expect((await claimOf(claimId)).amount).toBe(100)
    })
  })

  it('leaves the claim alone when a rättelse moves another line of the verifikat', async () => {
    const s = await seed()
    const { claimId, entryId } = await insertClaim(s, { liability: '2820' })
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '5410'`,
      [entryId],
    )
    await getPool().query(`SELECT public.correct_entry_lines_inline($1, $2, $3::uuid[], $4::jsonb, $5)`, [
      s.companyId,
      entryId,
      [rows[0]!.id],
      JSON.stringify([{ account_number: '5410', debit_amount: AMOUNT, credit_amount: 0, line_description: 'Skruvdragare' }]),
      s.userId,
    ])
    expect(await accountOf(claimId)).toBe('2820')
  })

  it('follows for a claim a bank payment holds, by either path, while its amount stays locked', async () => {
    const s = await seed()
    const employeeId = await insertEmployee(s)
    const cashAccountId = await insertCashAccount({
      companyId: s.companyId,
      ledgerAccount: '1930',
      iban: 'SE4550000000058398257466',
      source: 'enable_banking',
    })
    const { claimId, entryId } = await insertClaim(s, { employeeId, liability: '2820' })
    const { rows } = await getPool().query<{ r: { ok: boolean } }>(
      `SELECT public.create_expense_payout_payment_order($1, $2::uuid[], $3, $4::jsonb, '2026-08-31'::date, 'Utlägg', $5, $6) AS r`,
      [
        s.companyId,
        [claimId],
        cashAccountId,
        JSON.stringify({ iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }),
        randomUUID(),
        s.userId,
      ],
    )
    expect(rows[0]!.r).toMatchObject({ ok: true })

    await moveDebtInline(s, entryId, '2820', [['2845', AMOUNT]])
    expect(await accountOf(claimId)).toBe('2845')

    const correctedId = await insertEntry(s, [['2893', AMOUNT]], 'correction')
    await getPool().query(`UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1`, [claimId, correctedId])
    const { rows: claim } = await getPool().query(`SELECT journal_entry_id, liability_account FROM public.expense_claims WHERE id = $1`, [claimId])
    expect(claim).toEqual([{ journal_entry_id: correctedId, liability_account: '2893' }])
    await expect(getPool().query(`UPDATE public.expense_claims SET amount_sek = 1 WHERE id = $1`, [claimId])).rejects.toMatchObject({
      code: '23514',
      hint: 'expense_claim_in_bank_payment',
    })
  })

  it('moves the payslip line of a run not booked yet, and leaves a booked one', async () => {
    const s = await seed()
    const employeeId = await insertEmployee(s)
    const lineOn = async (month: number, status: 'draft' | 'booked') => {
      const { claimId, entryId } = await insertClaim(s, { employeeId, liability: '2820' })
      const runId = randomUUID()
      await getPool().query(
        `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
         VALUES ($1, $2, $3, 2026, $4, '2026-08-25', 'draft')`,
        [runId, s.companyId, s.userId, month],
      )
      const { rows: sre } = await getPool().query<{ id: string }>(
        `INSERT INTO public.salary_run_employees
           (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
         VALUES ($1, $2, $3, 100, 30000, 'monthly') RETURNING id`,
        [runId, employeeId, s.companyId],
      )
      await getPool().query(
        `INSERT INTO public.salary_line_items
           (salary_run_employee_id, company_id, item_type, description, amount,
            is_taxable, is_avgift_basis, is_vacation_basis, account_number, source_expense_claim_id)
         VALUES ($1, $2, 'expense_reimbursement', 'Utlägg: Kvitto', $3, false, false, false, '2820', $4)`,
        [sre[0]!.id, s.companyId, AMOUNT, claimId],
      )
      if (status === 'booked') {
        const salaryEntryId = await insertPostedJournalEntry({
          userId: s.userId,
          companyId: s.companyId,
          fiscalPeriodId: s.fiscalPeriodId,
          entryDate: '2026-08-25',
          voucherNumber: voucher++,
          sourceType: 'salary_payment',
          sourceId: runId,
          lines: [
            { accountNumber: '2820', debitAmount: AMOUNT, creditAmount: 0 },
            { accountNumber: '1930', debitAmount: 0, creditAmount: AMOUNT },
          ],
        })
        await getPool().query(`UPDATE public.salary_runs SET status = 'booked', salary_entry_id = $2 WHERE id = $1`, [runId, salaryEntryId])
      }
      await moveDebtInline(s, entryId, '2820', [['2845', AMOUNT]])
      const { rows } = await getPool().query<{ account_number: string }>(
        `SELECT account_number FROM public.salary_line_items WHERE source_expense_claim_id = $1`,
        [claimId],
      )
      return { claim: await accountOf(claimId), line: rows[0]!.account_number }
    }

    expect(await lineOn(8, 'draft')).toEqual({ claim: '2845', line: '2845' })
    expect(await lineOn(9, 'booked')).toEqual({ claim: '2845', line: '2820' })
  })

  it('takes a debt account and nothing else', async () => {
    const s = await seed()
    const { claimId } = await insertClaim(s)
    for (const account of ['1930', '2440', '2990', '28', '28450']) {
      await expect(
        getPool().query(`UPDATE public.expense_claims SET liability_account = $2 WHERE id = $1`, [claimId, account]),
      ).rejects.toMatchObject({ code: '23514' })
    }
  })
})
