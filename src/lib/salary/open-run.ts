/**
 * Writes meant for a salary run before approval, held to that in the
 * database at the moment they land.
 *
 * A write to a run's roster rows or payslip lines finds the run before
 * approval first (its door's draft check, or the clear's choice of runs) and
 * writes in a later request. An approval that commits in between used to see
 * nothing of it, and the write landed on the approved run: figures, lines or
 * a cleared calculation nobody approved. The write now names, in a request
 * header, what the database does when its run is past review by then
 * (salary_run_employees_while_open and salary_line_items_while_open,
 * migration 20261213220000): the door's own write is refused (PT409
 * SALARY_RUN_NOT_OPEN), and the clear of the calculation leaves such a run
 * as it is, since an approved run keeps what it was approved with.
 *
 * A write without the header is not held: the approval's and the booking's
 * own follow-up writes, a new run and a correction run write past review on
 * purpose. The calculation holds its writes another way (begin_salary_run_save
 * in run-calculation.ts).
 */

/** The request header the triggers read. */
export const OPEN_RUN_HEADER = 'x-accounted-salary-run-open'

type HeaderedWrite<W> = { setHeader(name: string, value: string): W }

/** A door's write: refused when its run is past review by the time it lands. */
export function whileRunOpen<W extends HeaderedWrite<W>>(write: W): W {
  return write.setHeader(OPEN_RUN_HEADER, 'refuse')
}

/** The clear of the calculation: rows of a run past review are left as they are. */
export function onlyOpenRuns<W extends HeaderedWrite<W>>(write: W): W {
  return write.setHeader(OPEN_RUN_HEADER, 'skip')
}
