/**
 * The absence types of the payroll calendar: salary_absence_days.absence_type
 * and employee_absence_requests.absence_type hold exactly these.
 *
 * A module of its own, with no imports, so a client component can offer the
 * types without pulling in the API schemas (lib/api/schemas.ts builds
 * AbsenceTypeSchema from this list).
 */
export const ABSENCE_TYPES = [
  'sick',
  'vab',
  'parental',
  'pregnancy',
  'care_relative',
  'study',
  'unpaid_leave',
  'other_leave',
] as const

export type AbsenceType = (typeof ABSENCE_TYPES)[number]

export function isAbsenceType(value: unknown): value is AbsenceType {
  return typeof value === 'string' && (ABSENCE_TYPES as readonly string[]).includes(value)
}
