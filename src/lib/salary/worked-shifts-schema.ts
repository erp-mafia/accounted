/**
 * The shifts of one day in a request. In a file of its own so that a schema
 * can read it without the register's service (worked-days.ts).
 */
import { z } from 'zod'
import { isClockTime } from '@/lib/invariants/clock-time'
import { clockTimeSchema } from '@/lib/invariants/zod'
import { MAX_SHIFTS_PER_DAY, shiftListProblem, type WorkedShift } from './worked-shifts'

/**
 * Times that exist, in a list. An empty one is no times, as in an answer.
 * Whether they can be one day's work is asked with dayShiftsProblem, where the
 * rest of the day is known too.
 */
export const ShiftTimesSchema = z
  .array(z.object({ start_time: clockTimeSchema, end_time: clockTimeSchema }))
  .max(MAX_SHIFTS_PER_DAY)

/**
 * shiftListProblem of a list that may still hold a time that is not one, or
 * too many shifts: Zod asks a check on a list also when a time in it has
 * failed its own, that one is said already, and the clock cannot be read from
 * it. `readable` is false then.
 */
export function dayShiftsProblem(
  shifts: readonly WorkedShift[],
  hoursAreStated: boolean,
): { readable: boolean; problem: ReturnType<typeof shiftListProblem> } {
  const readable =
    shifts.length <= MAX_SHIFTS_PER_DAY &&
    shifts.every((shift) => isClockTime(shift.start_time) && isClockTime(shift.end_time))
  return { readable, problem: readable ? shiftListProblem(shifts, hoursAreStated) : null }
}

/**
 * A list that can be one day's work, in order. An empty one is no times, as in
 * an answer. For the app's own pages, which show the hours beside the times:
 * the same time twice is a whole day and night, also when the hours are left
 * out to be counted.
 */
export const WorkedShiftsSchema = ShiftTimesSchema.superRefine((shifts, ctx) => {
  const { problem } = dayShiftsProblem(shifts, true)
  if (problem) ctx.addIssue({ code: 'custom', path: [problem.index], message: problem.message })
})
