/**
 * What the standard codes of a pay file mean here: PAXml's tidkod and
 * lonkod lists (www.paxml.se, version 2.2), which a CSV file uses too.
 *
 * A code routes to one of the registers a salary run reads, or is a pay
 * code that needs one of the company's pay types (the mapping step), or is
 * read and left out with a line saying so. Only codes whose meaning is
 * certain route by themselves: everything else is a pay code the person
 * maps, or left out.
 */
import type { AbsenceType } from '../absence-types'

export type StandardCodeRoute =
  /** Hours worked on the date: the worked-days register (timlön, OB rules). */
  | { kind: 'worked' }
  /** A day of absence of this type: the absence register. */
  | { kind: 'absence'; absenceType: AbsenceType }
  /**
   * Saved, unpaid or advance vacation: read and named, not brought in. The
   * payroll calendar's vacation days are the year's paid days (absence type
   * 'vacation', register-vacation-days.ts); these other pools have no day
   * there, so they stay on the payslip by hand.
   */
  | { kind: 'vacation' }
  /** Monthly or hourly base pay: the salary run computes it from the employee record. */
  | { kind: 'base_pay' }
  /** No pay of its own (schedule, flex, a time bank): read and left out. */
  | { kind: 'ignored' }

/**
 * Standard codes with a route of their own. Every other code, standard
 * (OB1, ÖT1, MER, JR1, BONUS, INR_FRI, ...) or the sender's own lonart, is a
 * pay code: it reaches the pay-input register through a pay type.
 */
const ROUTES: Record<string, StandardCodeRoute> = {
  ARB: { kind: 'worked' },
  TID: { kind: 'worked' },
  // Sick pay: karensavdrag and sjuklön are derived from the days, so every
  // sick variant the sender tells apart is one type here. An arbetsskada
  // gives sjuklön the same way in the employer's period.
  SJK: { kind: 'absence', absenceType: 'sick' },
  SJK_KAR: { kind: 'absence', absenceType: 'sick' },
  SJK_LÖN: { kind: 'absence', absenceType: 'sick' },
  SJK_ERS: { kind: 'absence', absenceType: 'sick' },
  SJK_PEN: { kind: 'absence', absenceType: 'sick' },
  ASK: { kind: 'absence', absenceType: 'sick' },
  // Tillfällig föräldrapenning, the days around a birth included: the AGI
  // reports both as tillfällig föräldrapenning.
  VAB: { kind: 'absence', absenceType: 'vab' },
  PAP: { kind: 'absence', absenceType: 'vab' },
  FPE: { kind: 'absence', absenceType: 'parental' },
  HAV: { kind: 'absence', absenceType: 'pregnancy' },
  NÄR: { kind: 'absence', absenceType: 'care_relative' },
  UTB: { kind: 'absence', absenceType: 'study' },
  TJL: { kind: 'absence', absenceType: 'unpaid_leave' },
  SMB: { kind: 'absence', absenceType: 'other_leave' },
  MIL: { kind: 'absence', absenceType: 'other_leave' },
  // Paid vacation days go into the payroll calendar like other absence: the
  // salary run counts the days and prices them by the employee's vacation
  // rule (#5035, Semesterlagen 3 a and 12 a §§).
  SEM: { kind: 'absence', absenceType: 'vacation' },
  SEM_BET: { kind: 'absence', absenceType: 'vacation' },
  SEM_SPA: { kind: 'vacation' },
  SEM_OBE: { kind: 'vacation' },
  SEM_FÖR: { kind: 'vacation' },
  MÅNLÖN: { kind: 'base_pay' },
  TIMLÖN: { kind: 'base_pay' },
  KOM: { kind: 'ignored' },
  ATK: { kind: 'ignored' },
  ATF: { kind: 'ignored' },
  SCH: { kind: 'ignored' },
  FLX: { kind: 'ignored' },
  FRX: { kind: 'ignored' },
  NVX: { kind: 'ignored' },
  ...Object.fromEntries(
    ['TS1', 'TS2', 'TS3', 'TS4', 'TS5', 'TS6', 'TS7', 'TS8', 'TS9'].map((code) => [code, { kind: 'ignored' } as const]),
  ),
}

/** A code as the routes and the mapping compare it: trimmed, upper case. */
export function codeKey(code: string): string {
  return code.trim().toLocaleUpperCase('sv-SE')
}

/** The route of a standard code, or null for a pay code (it needs a pay type). */
export function standardCodeRoute(code: string): StandardCodeRoute | null {
  return ROUTES[codeKey(code)] ?? null
}

/** OB codes (obekväm arbetstid, also during sick leave): paid twice if the company's own OB rules price the same hours. */
const OB_CODE = /^O[BS][1-5]$/
/** Overtime codes (övertid, övertid as time off): paid twice if the company's own overtime rules price the same hours. */
const OVERTIME_CODE = /^Ö[TK][1-5]$/

export type PremiumCodeKind = 'ob' | 'overtime'

/** Whether a pay code is a standard OB or overtime code, which the company's premium rules may price too. */
export function premiumCodeKind(code: string): PremiumCodeKind | null {
  const key = codeKey(code)
  if (OB_CODE.test(key)) return 'ob'
  if (OVERTIME_CODE.test(key)) return 'overtime'
  return null
}
