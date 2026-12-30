/**
 * What an approval answers for a thrown error (../thrown-refusal.ts): the
 * registry's code and sentences when it knows the error, never the database's
 * own words when nobody does.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  BookedSalaryRunStornoError,
  BookkeepingDatabaseError,
  FiscalPeriodNotFoundError,
  IssuedInvoiceStornoError,
  JournalEntryNotBalancedError,
  MeaninglessCorrectionError,
  PaidExpenseClaimStornoError,
  RegisteredExpenseClaimStornoError,
  UnexplainedPaidStornoError,
} from '@/lib/bookkeeping/errors'
import { dbError } from '@/lib/errors/db-error'
import { looksLikeUserFacingSwedish } from '@/lib/errors/get-error-message'
import { codedRefusal } from '@/lib/errors/refusal'
import { getErrorEntry, listErrorCodes } from '@/lib/errors/structured-errors'
import { userFacing } from '@/lib/errors/user-facing'
import { knownRefusal, thrownReason, thrownRefusal, withoutDatabaseText, withoutDatabaseWords } from '../thrown-refusal'

const UNEXPECTED_SV = 'Ett oväntat fel uppstod. Försök igen om en stund, och kontakta supporten om det fortsätter.'
const UNEXPECTED_EN = 'An unexpected error occurred. Try again in a moment, and contact support if it keeps happening.'

/** A supabase-js error half, as a service that throws it hands it on. */
const raised = (code: string, message: string) => Object.assign(new Error(message), { code })

/** How the database words a failure, one per kind that can reach an approval. */
const DATABASE_TEXTS = [
  'infinite recursion detected in policy for relation "company_members"',
  'column reference "company_id" is ambiguous',
  'record "v_row" is not assigned yet',
  'JWT expired',
  'upstream request timeout',
  '<html><head><title>502 Bad Gateway</title></head></html>',
  'duplicate key value violates unique constraint "customers_company_id_org_number_key"',
  'insert or update on table "invoices" violates foreign key constraint "invoices_customer_id_fkey"',
  'new row for relation "invoices" violates check constraint "invoices_total_check"',
  'new row violates row-level security policy for table "invoices"',
  'null value in column "company_id" of relation "invoices" violates not-null constraint',
  'invalid input syntax for type uuid: "Företag 1"',
  'invalid input value for enum invoice_status: "x"',
  'value too long for type character varying(12)',
  'numeric field overflow',
  'permission denied for table peppol_access',
  'permission denied for function commit_journal_entry',
  'relation "public.invoices" does not exist',
  'column invoices.foo does not exist',
  'column "foo" of relation "invoices" does not exist',
  'function public.foo(uuid) does not exist',
  'record "new" has no field "foo"',
  'syntax error at or near "from"',
  'canceling statement due to statement timeout',
  'deadlock detected',
  'could not obtain lock on row in relation "invoices"',
  'current transaction is aborted, commands ignored until end of transaction block',
  'terminating connection due to administrator command',
  'sorry, too many clients already',
  'Timed out acquiring connection from connection pool.',
  'query returned more than one row',
  'JSON object requested, multiple (or no) rows returned',
  'Cannot coerce the result to a single JSON object',
  "Could not find the table 'public.foo' in the schema cache",
  'TypeError: fetch failed',
  'Supabase answered HTTP 502 without JSON: Bad gateway',
  'Could not query the database for the schema cache. Retrying.',
  'Database connection error. Retrying the connection.',
  'An invalid response was received from the upstream server',
  'cached plan must not change result type',
  'cache lookup failed for relation 16402',
  'tuple concurrently updated',
  'could not open relation with OID 16402',
  'could not extend file "base/16384/16402": No space left on device',
  'out of memory',
]

describe('an error the registry knows', () => {
  it.each<[string, Error]>([
    ['EXPENSE_CLAIM_STORNO_REGISTERED', new RegisteredExpenseClaimStornoError('claim-1')],
    ['EXPENSE_CLAIM_STORNO_PAID', new PaidExpenseClaimStornoError('claim-1')],
    ['SALARY_RUN_STORNO_BOOKED', new BookedSalaryRunStornoError('run-1')],
    ['INVOICE_STORNO_ISSUED', new IssuedInvoiceStornoError('invoice-1')],
    ['JOURNAL_ENTRY_NOT_BALANCED', new JournalEntryNotBalancedError(10703, 10702.5)],
    ['FISCAL_PERIOD_NOT_FOUND', new FiscalPeriodNotFoundError()],
    ['MEANINGLESS_CORRECTION', new MeaninglessCorrectionError('identical_to_original')],
    ['PERIOD_NOT_LOCKED', codedRefusal('PERIOD_NOT_LOCKED', 'Period must be locked before closing')],
  ])('%s: its code, status, Swedish sentence, English and way forward', (code, err) => {
    const entry = getErrorEntry(code)!
    const refusal = thrownRefusal(err)
    expect(refusal).toMatchObject({ errorCode: code, status: entry.httpStatus, data: { message_en: err.message } })
    expect(looksLikeUserFacingSwedish(refusal.error)).toBe(true)
    expect(refusal.data?.remediation).toEqual(entry.remediation)
  })

  it('says the registry\'s Swedish for a storno that has its own way, with what it is about', () => {
    expect(thrownRefusal(new BookedSalaryRunStornoError('run-1'))).toMatchObject({
      error: getErrorEntry('SALARY_RUN_STORNO_BOOKED')!.message_sv,
      data: { salaryRunId: 'run-1' },
    })
  })

  it('keeps the sentences an error wrote itself', () => {
    const own = new UnexplainedPaidStornoError('invoice-1', 'F-12', 'customer')
    expect(thrownRefusal(own)).toMatchObject({ error: own.message, data: { message_en: own.messageEn } })
    const spoken = userFacing(new Error('Perioden har utkast kvar. Bokför eller ta bort dem först.'), 'PERIOD_LOCK_HAS_DRAFTS')
    // It has no English of its own: the registry's.
    expect(thrownRefusal(spoken)).toMatchObject({
      error: spoken.message,
      data: { message_en: getErrorEntry('PERIOD_LOCK_HAS_DRAFTS')!.message_en },
    })
  })

  it('names the fields a schema refused', () => {
    const { error } = z.object({ amount: z.number() }).safeParse({})
    expect(thrownRefusal(error)).toMatchObject({
      errorCode: 'VALIDATION_ERROR',
      error: 'amount: Obligatoriskt fält saknas.',
      data: { issues: [{ field: 'amount' }] },
    })
  })

  it('a row that is not there is not found', () => {
    const missing = Object.assign(new Error('JSON object requested, multiple (or no) rows returned'), {
      code: 'PGRST116',
      details: 'The result contains 0 rows',
    })
    expect(thrownRefusal(missing)).toMatchObject({
      errorCode: 'NOT_FOUND',
      status: 404,
      data: { message_en: expect.stringMatching(/^Not found: no record with that id/) },
    })
  })

  it('a lock behind the engine\'s own database error is the lock, in the registry\'s words', () => {
    const behind = new BookkeepingDatabaseError('post_corrected_entry', 'Cannot post in a locked or closed fiscal period: Räkenskapsår 2026', '23514')
    const entry = getErrorEntry('PERIOD_LOCKED')!
    expect(thrownRefusal(behind)).toMatchObject({
      errorCode: 'PERIOD_LOCKED',
      error: entry.message_sv,
      data: { message_en: entry.message_en },
    })
  })

  it('a database error the engine names keeps the code and none of the cause', () => {
    const failed = new BookkeepingDatabaseError('create_corrected_lines', 'null value in column "företag" violates not-null constraint', '23502')
    const refusal = thrownRefusal(failed)
    expect(refusal).toMatchObject({ errorCode: 'BOOKKEEPING_DATABASE_ERROR', status: 500 })
    expect(JSON.stringify(refusal)).not.toMatch(/företag|constraint/)
  })

  it('but the agent reads why one of our own functions refused the engine', () => {
    const refused = new BookkeepingDatabaseError('commit_asset_depreciation', 'Later depreciation is already posted for asset 1', '23514')
    expect(thrownRefusal(refused)).toMatchObject({
      errorCode: 'BOOKKEEPING_DATABASE_ERROR',
      data: { message_en: 'Later depreciation is already posted for asset 1' },
    })
  })

  it('a verifikat that is posted but could not be read back is never one that was not saved', () => {
    const unread = new BookkeepingDatabaseError(
      'fetch_asset_disposal_entry',
      'disposal voucher is committed but could not be reloaded: canceling statement due to statement timeout',
      undefined,
      'je-1',
    )
    expect(thrownRefusal(unread)).toMatchObject({
      errorCode: 'VOUCHER_POSTED_THEN_FAILED',
      error: getErrorEntry('VOUCHER_POSTED_THEN_FAILED')!.message_sv,
      status: 409,
      data: { journal_entry_id: 'je-1', message_en: 'disposal voucher is committed but could not be reloaded.' },
    })
  })

  it('takes no code from an engine error that left its SQLSTATE out: busy invites a retry, and a storno may stand', () => {
    const busy = new BookkeepingDatabaseError('create_corrected_lines', 'CASH_ACCOUNT_OPERATION_BUSY: another booking is being numbered')
    expect(getErrorEntry('CASH_ACCOUNT_OPERATION_BUSY')).toBeDefined()
    expect(thrownRefusal(busy)).toMatchObject({ errorCode: 'BOOKKEEPING_DATABASE_ERROR', status: 500 })
  })

  it.each<[string, unknown]>([
    ['INVOICE_QUOTE_ALREADY_INVOICED', raised('P0001', 'INVOICE_QUOTE_ALREADY_INVOICED')],
    ['SETOFF_VOUCHER_LOCKED', dbError(raised('P0001', 'SETOFF_VOUCHER_LOCKED: the voucher of a set-off'))],
    ['COLLECTION_BATCH_EMPTY', raised('22023', 'COLLECTION_BATCH_EMPTY: no invoice is left')],
    [
      'KONTANTMETOD_CARRIED_INVOICE_CASH_ENTRY',
      new BookkeepingDatabaseError('commit_entry', 'KONTANTMETOD_CARRIED_INVOICE_CASH_ENTRY: the invoice is carried', '23514'),
    ],
  ])('%s: a code one of our functions raised as its text', (code, err) => {
    const { message_sv, message_en, httpStatus } = getErrorEntry(code)!
    expect(thrownRefusal(err)).toMatchObject({ errorCode: code, error: message_sv, status: httpStatus, data: { message_en } })
  })

  it('a delete a register refuses says which, not the constraint', () => {
    const refused = dbError(
      raised('23503', 'update or delete on table "salary_runs" violates foreign key constraint "fk_payment_orders_salary_run" on table "payment_orders"'),
    )
    const refusal = thrownRefusal(refused)
    expect(refusal).toMatchObject({ errorCode: 'SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT', status: 409 })
    expect(JSON.stringify(refusal)).not.toMatch(/fk_payment_orders|violates/)
  })
})

describe('an error nobody knows', () => {
  it.each(DATABASE_TEXTS)('never says what the database said: %s', (text) => {
    const thrown = [
      new Error(text),
      raised('XX000', text),
      { message: text, code: '42P01' },
      dbError({ message: text }),
      dbError({ message: text, code: '23505' }),
      new Error(`Failed to save the row: ${text}`),
      dbError({ message: text, code: '22P02' }, 'Kunde inte läsa banktransaktionen'),
    ]
    for (const err of thrown) {
      const refusal = thrownRefusal(err)
      const answer = JSON.stringify(refusal)
      expect(answer).not.toContain(JSON.stringify(text).slice(1, -1))
      expect(withoutDatabaseWords(answer)).toBe(answer)
      expect(looksLikeUserFacingSwedish(refusal.error)).toBe(true)
      expect(refusal.errorCode).toBeUndefined()
      expect(refusal.status).toBe(500)
    }
    const wrapped = [
      thrownRefusal(new BookkeepingDatabaseError('create_draft_entry', text)),
      thrownRefusal(new BookkeepingDatabaseError('create_draft_entry', text, 'P0001')),
      withoutDatabaseText({ error: text, data: { reason: text } }),
    ]
    for (const refusal of wrapped) expect(JSON.stringify(refusal)).not.toContain(JSON.stringify(text).slice(1, -1))
  })

  it('answers what every unexpected error does, in both languages', () => {
    const unexpected = { error: UNEXPECTED_SV, status: 500, data: { message_en: UNEXPECTED_EN } }
    // The app's sentences for these codes ask for a permission or a field.
    expect(thrownRefusal(raised('42501', 'permission denied for table peppol_access'))).toEqual(unexpected)
    expect(thrownRefusal(raised('23502', 'null value in column "x" violates not-null constraint'))).toEqual(unexpected)
    expect(thrownRefusal(raised('23503', 'insert or update on table "a" violates foreign key constraint "b"'))).toEqual(unexpected)
    expect(thrownRefusal(undefined).error).toBe(UNEXPECTED_SV)
  })

  it('says of a row that is there already what the app says of it', () => {
    expect(thrownRefusal(raised('23505', 'duplicate key value violates unique constraint "x"'))).toEqual({
      error: 'En post med samma uppgifter finns redan.',
      status: 500,
      data: { message_en: 'A record with the same details already exists.' },
    })
  })

  it('keeps a Swedish sentence our own trigger raised under a database code', () => {
    const sentence = 'Beloppet ändras inte efter registreringen.'
    expect(thrownRefusal(raised('42501', sentence))).toEqual({ error: sentence, status: 500 })
  })

  it('withholds a text the database wrote in words not listed, and keeps what our own code said before it', () => {
    const odd = raised('XX001', 'unexpected data beyond EOF in block 4 of relation base/16384/16402')
    expect(JSON.stringify(thrownRefusal(odd))).not.toContain('16402')
    expect(thrownRefusal(dbError(odd, 'Kunde inte läsa fakturan'))).toEqual({ error: 'Kunde inte läsa fakturan.', status: 500 })
    // An answer that never came has no SQLSTATE.
    const none = { message: 'no Route matched with those values' }
    const engine = new BookkeepingDatabaseError('resolve_account_ids', none.message)
    expect(JSON.stringify([none, dbError(none), engine].map(thrownRefusal))).not.toContain('Route')
    expect(thrownRefusal(dbError(none, 'Kunde inte läsa fakturan'))).toEqual({ error: 'Kunde inte läsa fakturan.', status: 500 })
  })

  it.each([
    ['P0002', 'invoice not found or not eligible for Peppol staging'],
    ['23514', 'terminal invoice delivery (sent) is immutable'],
    ['42501', 'Only byrå team owners and admins can change this'],
    ['55000', 'undo_register_import: run 1 is already undone'],
  ])('a reason one of our functions raised under %s reaches the agent, and never the person in English', (code, reason) => {
    for (const err of [raised(code, reason), dbError(raised(code, reason))]) {
      expect(thrownRefusal(err)).toEqual({ error: UNEXPECTED_SV, status: 500, data: { message_en: reason } })
    }
  })

  it('keeps what our own code said before the database', () => {
    const read = dbError(raised('22P02', 'invalid input syntax for type uuid: "x"'), 'Kunde inte läsa banktransaktionen')
    expect(thrownRefusal(read)).toEqual({ error: 'Kunde inte läsa banktransaktionen.', status: 500 })
    expect(thrownRefusal(new Error('Failed to request Peppol access: permission denied for table peppol_access'))).toEqual({
      error: UNEXPECTED_SV,
      status: 500,
      data: { message_en: 'Failed to request Peppol access.' },
    })
  })

  it('keeps a sentence of ours, for the person in Swedish and for the agent in English', () => {
    expect(thrownRefusal(new Error('Milersättning bokförs per kalenderår: dela upp perioden per år'))).toEqual({
      error: 'Milersättning bokförs per kalenderår: dela upp perioden per år',
      status: 500,
    })
    expect(thrownRefusal(raised('P0001', 'The batch was already sent'))).toEqual({
      error: UNEXPECTED_SV,
      status: 500,
      data: { message_en: 'The batch was already sent' },
    })
  })

  it('ends where a call that failed answered, in whatever words, unless those are Swedish or a code', () => {
    const native = 'unexpected data beyond EOF in block 4 of relation base/16384/16402'
    expect(thrownRefusal(new Error(`Kunde inte påbörja övergången till K3: ${native}`))).toEqual({
      error: 'Kunde inte påbörja övergången till K3.',
      status: 500,
    })
    expect(thrownRefusal(new Error(`Gjort: inbox items read failed: ${native}`)).data).toEqual({ message_en: 'Gjort: inbox items read failed.' })
    expect(thrownRefusal(new Error('unexpected end of data in "Räkningar för året"')).error).toBe(UNEXPECTED_SV)
    expect(thrownRefusal(new Error('Kunde inte bokföra: Raden är redan bokförd.')).error).toBe('Kunde inte bokföra: Raden är redan bokförd.')
    for (const ours of [
      'Failed to activate: 5410, 6110',
      'The period spans two years: split it per calendar year',
      'Failed to create the payment voucher. The match was aborted: no changes were saved.',
    ]) {
      expect(thrownRefusal(new Error(ours)).data).toEqual({ message_en: ours })
    }
  })

  it('says the registry\'s English when it is known by what a failed call answered', () => {
    const locked = thrownRefusal(new Error('journal_entries update failed: Cannot write to locked/closed fiscal period "2025"'))
    expect(locked).toMatchObject({ errorCode: 'PERIOD_LOCKED', data: { message_en: getErrorEntry('PERIOD_LOCKED')!.message_en } })
  })

  it('is not known by a code that only its SQLSTATE suggests', () => {
    expect(knownRefusal(raised('23505', 'duplicate key value violates unique constraint "x"'))).toBeNull()
    expect(knownRefusal(raised('42501', 'permission denied for table x'))).toBeNull()
    expect(knownRefusal(raised('57014', 'canceling statement due to statement timeout'))).toBeNull()
    expect(knownRefusal(new Error('The bank timed out'))).toBeNull()
  })
})

describe('withoutDatabaseWords', () => {
  it('leaves every sentence of the registry alone', () => {
    const cut = listErrorCodes().filter((code) => {
      const { message_sv, message_en } = getErrorEntry(code)!
      return withoutDatabaseWords(message_sv) !== message_sv || withoutDatabaseWords(message_en) !== message_en
    })
    expect(cut).toEqual([])
  })

  it('has nothing left of a text that is only the database\'s', () => {
    for (const text of DATABASE_TEXTS) {
      expect(withoutDatabaseWords(text), text).toBeNull()
      expect(withoutDatabaseWords(`Database error: ${text}`), text).toBeNull()
      expect(withoutDatabaseWords(`Kunde inte spara: ${text}`), text).toBe('Kunde inte spara.')
    }
  })
})

describe('withoutDatabaseText: a refusal an executor returned', () => {
  const raw = 'invalid input syntax for type uuid: "x"'

  it('comes back as it is when it holds none of the database\'s words', () => {
    const refusal = { error: 'Result is zero: nothing to carry into equity', status: 400 }
    expect(withoutDatabaseText(refusal)).toBe(refusal)
    const committed: { error?: string; data?: Record<string, unknown> } = { data: { id: '1' } }
    expect(withoutDatabaseText(committed)).toBe(committed)
  })

  it('keeps our sentence, else the registry\'s for its code, else what an unexpected error answers', () => {
    expect(withoutDatabaseText({ error: `Kunde inte spara: ${raw}`, status: 500 })).toEqual({ error: 'Kunde inte spara.', status: 500 })
    expect(withoutDatabaseText({ error: raw, errorCode: 'PERIOD_LOCKED', status: 409 })).toEqual({
      error: getErrorEntry('PERIOD_LOCKED')!.message_sv,
      errorCode: 'PERIOD_LOCKED',
      status: 409,
    })
    expect(withoutDatabaseText({ error: raw, status: 400, data: { account_key: 'a' } })).toEqual({
      error: UNEXPECTED_SV,
      status: 400,
      data: { message_en: UNEXPECTED_EN, account_key: 'a' },
    })
  })

  it('has none of them in its details either', () => {
    const { message_sv } = getErrorEntry('FISCAL_PERIOD_CREATE_FAILED')!
    const data = { reason: raw, steps: [{ step: 'relink', message: `Kunde inte spara: ${raw}` }, { step: 'create', count: 0, note: null }] }
    expect(withoutDatabaseText({ error: message_sv, errorCode: 'FISCAL_PERIOD_CREATE_FAILED', status: 500, data })).toEqual({
      error: message_sv,
      errorCode: 'FISCAL_PERIOD_CREATE_FAILED',
      status: 500,
      data: { steps: [{ step: 'relink', message: 'Kunde inte spara.' }, { step: 'create', count: 0, note: null }] },
    })
  })

  describe('for something that broke, in words not listed', () => {
    const native = 'unexpected data beyond EOF in block 4 of relation base/16384/16402'

    it('keeps in its details what is surely ours', () => {
      const code = 'FISCAL_PERIOD_CREATE_FAILED'
      const reasonOf = (reason: string) =>
        withoutDatabaseText({ error: getErrorEntry(code)!.message_sv, errorCode: code, data: { reason, period_id: 'p-1' } }).data
      expect(reasonOf(native)).toEqual({ period_id: 'p-1' })
      expect(reasonOf(`Kunde inte spara: ${native}`)).toEqual({ reason: 'Kunde inte spara.', period_id: 'p-1' })
      for (const short of ['invalid MultiXactId: 0', 'internal error', 'SSL SYSCALL error: EOF detected', 'ucnv_fromUChars failed: U_INVALID_CHAR_FOUND', 'PANIC X']) {
        expect(reasonOf(short), short).toEqual({ period_id: 'p-1' })
      }
      for (const ours of [
        'overlaps_previous',
        'Perioden är låst.',
        'Följande konton behöver aktiveras: 5410, 6110',
        'Raden är redan bokförd: koppla den under Avstämning i stället.',
      ]) {
        expect(reasonOf(ours)).toEqual({ reason: ours, period_id: 'p-1' })
      }
    })

    it('says our label alone, and with a code the registry\'s sentence instead of English', () => {
      expect(withoutDatabaseText({ error: `Kunde inte skapa dimensionerna: ${native}`, status: 500 })).toEqual({
        error: 'Kunde inte skapa dimensionerna.',
        status: 500,
      })
      expect(withoutDatabaseText({ error: `Failed to remove the draft: ${native}`, errorCode: 'INVOICE_DELETE_FAILED', status: 500 }).error).toBe(
        getErrorEntry('INVOICE_DELETE_FAILED')!.message_sv,
      )
    })

    it('keeps English of ours without a code, up to what a call that failed answered', () => {
      expect(withoutDatabaseText({ error: `Failed to assign the number: ${native}`, status: 500 }).error).toBe('Failed to assign the number.')
      const halfDone = {
        error: 'The correction stopped after reversing 1 of 3 verifikat: Beloppet går inte att ändra. Stage it again: it skips the verifikat already reversed.',
        status: 500,
      }
      expect(withoutDatabaseText(halfDone)).toBe(halfDone)
    })

    it('leaves a refusal alone when nothing of ours broke: the reason is its own, or another party\'s', () => {
      const refused = { error: 'Nej', status: 409, data: { reason: 'the first year must start on the first of a month' } }
      expect(withoutDatabaseText(refused)).toBe(refused)
      const { message_sv } = getErrorEntry('PEPPOL_LOOKUP_FAILED')!
      const unreachable = { error: message_sv, errorCode: 'PEPPOL_LOOKUP_FAILED', data: { reason: 'the receiver is not registered' } }
      expect(withoutDatabaseText(unreachable)).toBe(unreachable)
    })
  })
})

describe('thrownReason: the cause inside a longer sentence', () => {
  it('is in English, without its full stop and without the database\'s words', () => {
    expect(thrownReason(new BookedSalaryRunStornoError('run-1'))).toBe('The voucher belongs to a booked payroll run. Correct the payroll run instead')
    expect(thrownReason(raised('23505', 'duplicate key value violates unique constraint "x"'))).toBe('A record with the same details already exists')
  })

  it('says no more of an error nobody knows than that: not to try again, inside a sentence about what is already done', () => {
    expect(thrownReason(raised('57014', 'canceling statement due to statement timeout'))).toBe('an unexpected error')
  })
})
