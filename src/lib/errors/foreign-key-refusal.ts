/**
 * A delete the database refused because other rows still point at the one
 * being deleted (Postgres 23503 on "update or delete on table ...", a
 * RESTRICT or NO ACTION foreign key). One definition for every reader:
 *
 *   - getErrorMessage (the dashboard): the Swedish sentence for a person.
 *   - getStructuredError (MCP tool errors) and errorResponse (v1 and the
 *     session API): a stable code an agent can branch on, an English
 *     sentence, and a remediation naming the way back (#2831).
 *
 * The other 23503, "insert or update on table ...", means the row points at
 * something that does not exist. That is not a refusal of a delete, so it is
 * not matched here and keeps its generic handling.
 *
 * Every mapped constraint is a delete a user or an agent can start and the
 * database refuses on purpose, before anything is removed. Sizing (#2831):
 * Postgres logs, 30 days to 2026-09-27, sandbox teardown excluded.
 *
 * The voucher DELETE (delete_last_voucher) on a verifikat a register still
 * points at. A posted verifikat is corrected, never deleted (BFL 5 kap. 5 §),
 * so each sentence names the register's own way back:
 *   - depreciation_schedules_journal_entry_id_fkey: planenlig avskrivning
 *     (issue #2779).
 *   - assets_disposal_journal_entry_id_fkey: avyttring or utrangering.
 *   - accrual_schedule_installments_journal_entry_id_fkey: a periodisering's
 *     monthly upplösning (7 refusals).
 *   - accrual_schedules_origin_journal_entry_id_fkey: the verifikat a
 *     periodisering starts from. The constraint does not say which kind of
 *     plan, so the sentence answers both. A verifikat that books an invoice:
 *     the credit cancels the invoice's own schedule and reverses its
 *     upplösningar (cancelSchedulesForSource), but not a plan set up by hand
 *     on that verifikat, which is undone by itself (cancelManualSchedule).
 *     Any other verifikat: a storno cancels its plans set up by hand
 *     (cancelManualSchedulesForOrigin), and a registration's storno those of
 *     its supplier invoice (supplier-invoice-plans.ts). A plan set up by hand is
 *     undone by itself too when the origin is a storno, which reverseEntry
 *     refuses. Either kind is when a posted month could not be reversed.
 *   - salary_runs_*_entry_id_fkey: the four verifikat a booked payroll run
 *     posts (2 refusals). The run's own storno (Korrigera lönekörning,
 *     gnubok_correct_salary_run, v1 POST /salary-runs/{id}/correct)
 *     reverses all of them together.
 * The draft payroll run DELETE (dashboard and v1):
 *   - salary_payment_files_salary_run_id_fkey: a run that went back to draft
 *     after its payment file was generated. The file is räkenskapsinformation
 *     kept for seven years (migration 20260919105035), so the run stays
 *     (3 refusals).
 *   - fk_payment_orders_salary_run: a run that went back to draft after a
 *     bank payment for it had been put up for signing or sent to the bank
 *     (migration 20261027100000). Going back is refused while one is approved,
 *     at the bank or executed, so on a draft none of them was carried out; an
 *     order that was claimed for a bank is kept, and the run with it. Payments
 *     cancelled before that go with the run
 *     (salary_run_deletes_unsent_payments, 20270101121116).
 *   - agi_declarations_salary_run_id_fkey: a run that went back to draft with
 *     an AGI that is kept, one that is filed for instance
 *     (lib/salary/run-status-recall.ts).
 *   - salary_absence_days_carried_to_run_fkey,
 *     salary_worked_days_carried_to_run_fkey and
 *     salary_pay_inputs_carried_to_run_fkey: a draft that late days from an
 *     earlier, already paid period are carried to (migration 20261125183000).
 *     Deleting it would leave the days deducted by no run, so the days go
 *     first (lib/salary/late-days.ts).
 * The document DELETE (dashboard Arkiv, v1 and MCP documents.delete):
 *   - transactions_document_id_fkey: a document that is still a bank
 *     transaction's underlag (ON DELETE RESTRICT, 20260506100000). It is
 *     detached from the transaction first (crm#230).
 *
 * tests/pg/delete-refusal-sentences.pg.test.ts reads the keys to salary runs,
 * invoices, supplier invoices and bank payments out of the database and fails
 * for one that is neither mapped here nor listed there with a reason.
 */
import type { StructuredErrorRemediation } from './structured-errors'

export type ForeignKeyRefusalCode =
  | 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER'
  | 'SALARY_RUN_DELETE_BLOCKED_BY_PAYMENT_FILE'
  | 'SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT'
  | 'SALARY_RUN_DELETE_BLOCKED_BY_AGI'
  | 'SALARY_RUN_DELETE_BLOCKED_BY_LATE_DAYS'
  | 'DOCUMENT_DELETE_BLOCKED_BY_TRANSACTION'
  | 'RECORD_STILL_REFERENCED'

export const FOREIGN_KEY_REFUSAL_CODES: ReadonlySet<string> = new Set<ForeignKeyRefusalCode>([
  'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
  'SALARY_RUN_DELETE_BLOCKED_BY_PAYMENT_FILE',
  'SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT',
  'SALARY_RUN_DELETE_BLOCKED_BY_AGI',
  'SALARY_RUN_DELETE_BLOCKED_BY_LATE_DAYS',
  'DOCUMENT_DELETE_BLOCKED_BY_TRANSACTION',
  'RECORD_STILL_REFERENCED',
])

/** Which register holds a refused row, for agents that branch further. */
export type ForeignKeyRefusalRegister =
  | 'depreciation'
  | 'disposal'
  | 'accrual_release'
  | 'accrual_origin'
  | 'payroll'
  | 'payment_file'
  | 'bank_payment'
  | 'agi_declaration'
  | 'late_days'
  | 'bank_transaction'

interface MappedRefusal {
  code: Exclude<ForeignKeyRefusalCode, 'RECORD_STILL_REFERENCED'>
  register: ForeignKeyRefusalRegister
  sv: string
  en: string
  remediation: StructuredErrorRemediation
}

export interface ForeignKeyRefusal {
  code: ForeignKeyRefusalCode
  /** The table whose rows still point at the one being deleted. */
  referencedBy: string | null
  register: ForeignKeyRefusalRegister | null
  /** The sentence for a person. Null when unmapped: the caller's 23503 floor applies. */
  message_sv: string | null
  message_en: string
  remediation: StructuredErrorRemediation
}

const STORNO: StructuredErrorRemediation = {
  description:
    'A posted verifikat that a register points at is corrected, never deleted (BFL 5 kap. 5 §). Reverse it with storno (gnubok_reverse_journal_entry), or correct it inline with gnubok_correct_entry while the period is open and unlocked.',
  tool: 'gnubok_reverse_journal_entry',
}

const DEPRECIATION_VOUCHER: MappedRefusal = {
  code: 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
  register: 'depreciation',
  sv: 'Verifikatet bokför en avskrivning i anläggningsregistret och kan inte raderas. Gör en rättelse (storno) i stället.',
  en: 'This voucher books a depreciation in the fixed asset register and cannot be deleted. Make a correction (storno) instead.',
  remediation: STORNO,
}
const DISPOSAL_VOUCHER: MappedRefusal = {
  code: 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
  register: 'disposal',
  sv: 'Verifikatet bokför en avyttring i anläggningsregistret och kan inte raderas. Gör en rättelse (storno) i stället.',
  en: 'This voucher books a disposal in the fixed asset register and cannot be deleted. Make a correction (storno) instead.',
  remediation: STORNO,
}
const ACCRUAL_RELEASE_VOUCHER: MappedRefusal = {
  code: 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
  register: 'accrual_release',
  sv: 'Verifikatet löser upp en periodisering och kan inte raderas. Gör en rättelse (storno) i stället.',
  en: 'This voucher releases an accrual and cannot be deleted. Make a correction (storno) instead.',
  remediation: STORNO,
}
const ACCRUAL_ORIGIN_VOUCHER: MappedRefusal = {
  code: 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
  register: 'accrual_origin',
  sv: 'En periodisering utgår från verifikatet, så det kan inte raderas. Om verifikatet bokför en faktura krediterar du fakturan, annars återför du verifikatet med storno. Ligger en periodisering som lagts upp för hand kvar ångrar du den under Periodiseringar.',
  en: 'An accrual starts from this voucher, so it cannot be deleted. If the voucher books an invoice, credit the invoice, otherwise reverse the voucher (storno). If an accrual set up by hand is still there, undo it under Accruals.',
  remediation: {
    description:
      'A voucher that books an invoice: credit the invoice (gnubok_credit_supplier_invoice for a supplier invoice, gnubok_credit_invoice for a customer invoice), which cancels the accrual schedule the invoice set up and reverses its posted releases. An accrual set up by hand on that voucher is not cancelled by the credit: undo it with gnubok_cancel_accrual_schedule. Any other voucher: reverse it with storno (gnubok_reverse_journal_entry), which cancels the accrual set up by hand and reverses its posted releases. A voucher that is itself a storno cannot be reversed, and a release that could not be reversed leaves the accrual active: undo the accrual with gnubok_cancel_accrual_schedule in both cases. The voucher stays either way.',
  },
}
const PAYROLL_VOUCHER: MappedRefusal = {
  code: 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
  register: 'payroll',
  sv: 'Verifikatet bokför en lönekörning och kan inte raderas. Använd Korrigera lönekörning (storno) på lönekörningen i stället.',
  en: 'This voucher books a payroll run and cannot be deleted. Use Correct payroll run (storno) on the payroll run instead.',
  remediation: {
    description:
      "Correct the payroll run as a whole: gnubok_correct_salary_run, or POST /api/v1/companies/{companyId}/salary-runs/{id}/correct (Korrigera lönekörning in the dashboard), reverses all of the run's verifikat together. Do not reverse one of them on its own.",
    tool: 'gnubok_correct_salary_run',
  },
}
const PAYROLL_RUN_WITH_PAYMENT_FILE: MappedRefusal = {
  code: 'SALARY_RUN_DELETE_BLOCKED_BY_PAYMENT_FILE',
  register: 'payment_file',
  sv: 'Lönekörningen kan inte raderas eftersom en betalfil har skapats för den, och betalfilen ska sparas i sju år. Ändra lönekörningen i stället.',
  en: 'This payroll run cannot be deleted because a payment file was generated for it, and that file must be kept for seven years. Edit the payroll run instead.',
  remediation: {
    description:
      'A generated payment file is kept for seven years, so the run it belongs to stays. Edit the draft run instead (gnubok_set_run_salary, gnubok_update_salary_run), or leave it unbooked.',
    tool: 'gnubok_update_salary_run',
  },
}

const PAYROLL_RUN_WITH_BANK_PAYMENT: MappedRefusal = {
  code: 'SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT',
  register: 'bank_payment',
  sv: 'Lönekörningen kan inte raderas eftersom en bankbetalning för den har lagts upp för signering eller skickats till banken, och betalningen sparas även om den aldrig genomfördes. Ändra lönekörningen i stället, eller låt den ligga kvar: ett utkast bokför ingenting.',
  en: 'This payroll run cannot be deleted because a bank payment for it was put up for signing or sent to the bank, and the payment is kept even if it was never carried out. Edit the payroll run instead, or leave it: a draft books nothing.',
  remediation: {
    description:
      'A bank payment that was put up for signing or sent to the bank is kept with its history, also when it was then cancelled or refused, so the run it belongs to stays; one cancelled before that is deleted with the run. Edit the draft run instead (gnubok_set_run_salary, gnubok_update_salary_run), or leave it as a draft, which books nothing. Deleting it again will not help.',
    tool: 'gnubok_update_salary_run',
  },
}

const PAYROLL_RUN_WITH_AGI: MappedRefusal = {
  code: 'SALARY_RUN_DELETE_BLOCKED_BY_AGI',
  register: 'agi_declaration',
  sv: 'Lönekörningen kan inte raderas eftersom en arbetsgivardeklaration (AGI) har skapats från den, och deklarationen sparas. Ändra lönekörningen i stället. Deklarationen ändras inte av det: skapa den på nytt, och lämna in den igen om den redan är inlämnad.',
  en: 'This payroll run cannot be deleted because an employer declaration (AGI) was created from it, and the declaration is kept. Edit the payroll run instead. That does not change the declaration: create it again, and file it again if it has already been filed.',
  remediation: {
    description:
      'An employer declaration (AGI) made from the run is kept, so the run it belongs to stays: deleting it again will not help. Edit the draft run instead (gnubok_set_run_salary, gnubok_update_salary_run). The declaration does not change with the run: create it again afterwards (gnubok_generate_agi), and file it again if it has already been filed.',
    tool: 'gnubok_update_salary_run',
  },
}

const PAYROLL_RUN_WITH_LATE_DAYS: MappedRefusal = {
  code: 'SALARY_RUN_DELETE_BLOCKED_BY_LATE_DAYS',
  register: 'late_days',
  sv: 'Lönekörningen kan inte raderas eftersom sent kända dagar från en tidigare, redan utbetald eller deklarerad period ska dras i den. Ta bort de dagarna först, eller låt körningen vara kvar.',
  en: 'This payroll run cannot be deleted because late days from an earlier, already paid or declared period are carried to it. Remove those days first, or keep the run.',
  remediation: {
    description:
      'Absence days from an earlier, already paid or declared period are carried to this draft run (carried_to_run_id) and would be deducted by no run without it. Delete those days first (gnubok_delete_absence; list them with gnubok_list_absence), then delete the run, or keep it.',
    tool: 'gnubok_delete_absence',
  },
}

/** The same refusal when worked hours are what is carried to the run. */
const PAYROLL_RUN_WITH_LATE_HOURS: MappedRefusal = {
  ...PAYROLL_RUN_WITH_LATE_DAYS,
  remediation: {
    description:
      'Worked hours from an earlier, already paid or declared period are carried to this draft run (carried_to_run_id) and would be paid by no run without it. Delete those hours first (gnubok_delete_worked_days; list them with gnubok_list_worked_days), then delete the run, or keep it.',
    tool: 'gnubok_delete_worked_days',
  },
}

/** The same refusal when pay inputs from another system are what is carried to the run. */
const PAYROLL_RUN_WITH_LATE_PAY_INPUTS: MappedRefusal = {
  ...PAYROLL_RUN_WITH_LATE_DAYS,
  remediation: {
    description:
      'Pay inputs from an earlier, already paid or declared period are carried to this draft run (carried_to_run_id) and would be paid by no run without it. Delete those rows first (DELETE /api/v1/companies/{companyId}/salary/pay-inputs for their source and dates; list them with GET /salary/pay-inputs), then delete the run, or keep it.',
  },
}

const DOCUMENT_ON_TRANSACTION: MappedRefusal = {
  code: 'DOCUMENT_DELETE_BLOCKED_BY_TRANSACTION',
  register: 'bank_transaction',
  sv: 'Underlaget är kopplat till en banktransaktion och kan inte tas bort. Koppla det från transaktionen först.',
  en: 'The document is attached to a bank transaction and cannot be deleted. Detach it from the transaction first.',
  remediation: {
    description:
      'The document is the underlag of a bank transaction (transactions.document_id). Detach it from the transaction first (POST /api/v1/companies/{companyId}/transactions/{id}/detach-document), then delete it. A document linked to a verifikat is never deleted.',
  },
}

const MAPPED_REFUSALS: Record<string, MappedRefusal> = {
  depreciation_schedules_journal_entry_id_fkey: DEPRECIATION_VOUCHER,
  assets_disposal_journal_entry_id_fkey: DISPOSAL_VOUCHER,
  accrual_schedule_installments_journal_entry_id_fkey: ACCRUAL_RELEASE_VOUCHER,
  accrual_schedules_origin_journal_entry_id_fkey: ACCRUAL_ORIGIN_VOUCHER,
  salary_runs_salary_entry_id_fkey: PAYROLL_VOUCHER,
  salary_runs_avgifter_entry_id_fkey: PAYROLL_VOUCHER,
  salary_runs_vacation_entry_id_fkey: PAYROLL_VOUCHER,
  salary_runs_pension_entry_id_fkey: PAYROLL_VOUCHER,
  salary_payment_files_salary_run_id_fkey: PAYROLL_RUN_WITH_PAYMENT_FILE,
  fk_payment_orders_salary_run: PAYROLL_RUN_WITH_BANK_PAYMENT,
  agi_declarations_salary_run_id_fkey: PAYROLL_RUN_WITH_AGI,
  salary_absence_days_carried_to_run_fkey: PAYROLL_RUN_WITH_LATE_DAYS,
  salary_worked_days_carried_to_run_fkey: PAYROLL_RUN_WITH_LATE_HOURS,
  salary_pay_inputs_carried_to_run_fkey: PAYROLL_RUN_WITH_LATE_PAY_INPUTS,
  transactions_document_id_fkey: DOCUMENT_ON_TRANSACTION,
}

const STILL_REFERENCED_REMEDIATION: StructuredErrorRemediation = {
  description:
    'Other records still point at this one; details.referenced_by names their table. Remove or re-point those records first, or keep this one (archive or deactivate it where the resource supports that). Retrying the same delete will not help.',
}

// Not anchored: dbError (lib/errors/db-error.ts) puts "Database error: " or the
// caller's own words before the database's.
const REFUSED_DELETE_RE = /\bupdate or delete on table "[^"]+" violates foreign key constraint "([^"]+)" on table "([^"]+)"/

/** The { code, message } pair a Postgres error carries, directly or nested. */
function databaseError(err: unknown): { code: string; message: string } | null {
  if (typeof err !== 'object' || err === null) return null
  const obj = err as Record<string, unknown>
  if (typeof obj.code === 'string' && typeof obj.message === 'string') {
    return { code: obj.code, message: obj.message }
  }
  if (typeof obj.error === 'object' && obj.error !== null) {
    const inner = obj.error as Record<string, unknown>
    if (typeof inner.code === 'string' && typeof inner.message === 'string') {
      return { code: inner.code, message: inner.message }
    }
  }
  return null
}

/**
 * The refusal a database error describes, or null when it is not a refused
 * delete. Accepts the error as supabase-js returns it or nested under
 * `error`.
 */
export function foreignKeyRefusal(err: unknown): ForeignKeyRefusal | null {
  const db = databaseError(err)
  if (!db || db.code !== '23503') return null
  const match = REFUSED_DELETE_RE.exec(db.message.trim())
  if (!match) return null
  const [, constraint, referencedBy] = match
  const mapped = MAPPED_REFUSALS[constraint]
  if (mapped) {
    return {
      code: mapped.code,
      referencedBy,
      register: mapped.register,
      message_sv: mapped.sv,
      message_en: mapped.en,
      remediation: mapped.remediation,
    }
  }
  return {
    code: 'RECORD_STILL_REFERENCED',
    referencedBy,
    register: null,
    message_sv: null,
    message_en: `This record cannot be deleted because other records still refer to it (table ${referencedBy}).`,
    remediation: STILL_REFERENCED_REMEDIATION,
  }
}
