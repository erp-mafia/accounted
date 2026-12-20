/**
 * Writes meant for a salary run before approval, held to that in the
 * database at the moment they land (migration 20261213220000).
 *
 * A write to a run's roster rows or payslip lines finds the run before
 * approval first (its door's draft check, or the clear's choice of runs) and
 * writes in a later request. An approval that commits in between used to see
 * nothing of it, and the write landed on the approved run: figures, lines or
 * a cleared calculation nobody approved. The write now names, in a request
 * header, what the database does when its run is past review by then
 * (salary_run_employees_while_open and salary_line_items_while_open): the
 * door's own write is refused (PT409 SALARY_RUN_NOT_OPEN, the status in the
 * hint), and the clear of the calculation leaves such a run as it is, since
 * an approved run keeps what it was approved with. A payslip line held this
 * way also clears its roster row's calculation in the same statement.
 *
 * A calculation holds its writes to its own save instead (heldToSave): the
 * run is held by the save's token from begin_salary_run_save until the run
 * totals, its last write, and approval waits for that.
 *
 * An input that lives in a table of its own (the employee card, the
 * registers, förmån, recurring lines, opening balances, shift premium rules,
 * pay types, the run's payment date) names what it reaches instead
 * (clearsOpenRuns, migration 20261220194000): the statement that writes it
 * clears the calculations it changes, so no calculation can save, and no
 * approval can land, between the input and its clear.
 *
 * A write without a header is not held: the approval's and the booking's own
 * follow-up writes, a new run and a correction run write past review on
 * purpose.
 */

/** The request header the triggers read for a door's write or the clear. */
export const OPEN_RUN_HEADER = 'x-accounted-salary-run-open'
/** The request header that names the calculation's save a write belongs to. */
export const SAVE_HEADER = 'x-accounted-salary-save'

/** The request header that names what a write of a calculation input reaches. */
export const INPUT_HEADER = 'x-accounted-salary-input'

type HeaderedWrite<W> = { setHeader(name: string, value: string): W }

/** How a shared writer holds its writes: whileRunOpen for a door, heldToSaveOf for the calculation. */
export type HoldWrite = <W extends HeaderedWrite<W>>(write: W) => W

/** A door's write: refused when its run is past review by the time it lands. */
export function whileRunOpen<W extends HeaderedWrite<W>>(write: W): W {
  return write.setHeader(OPEN_RUN_HEADER, 'refuse')
}

/** The clear of the calculation: rows of a run past review are left as they are. */
export function onlyOpenRuns<W extends HeaderedWrite<W>>(write: W): W {
  return write.setHeader(OPEN_RUN_HEADER, 'skip')
}

/** What a write to a salary register reaches, as its door found it. */
export interface InputReach {
  /**
   * The runs before approval whose calculation does not read the write
   * (invalidateRegisterReaders): they stay current. Named as the runs to
   * leave, not the runs to clear, so a run the door never saw is cleared.
   */
  spared: readonly string[]
  /**
   * The drafts that read the written days (register-locks.ts). One of them
   * past draft when the write lands refuses it (runNoLongerOpen), as the
   * register lock refuses it a moment later.
   */
  drafts: readonly string[]
}

/**
 * A write of a calculation input in a table of its own: in the same
 * statement the database clears the calculation of every row it reaches on a
 * run before approval (salary_input_clears_open_runs). The employee card and
 * what hangs on it reach that employee on every such run, a shift premium
 * rule or a pay type everyone, the payment date its own run; a register
 * write names the runs it leaves and the drafts it is held to.
 */
export function clearsOpenRuns<W extends HeaderedWrite<W>>(write: W, reach: InputReach = { spared: [], drafts: [] }): W {
  return write.setHeader(INPUT_HEADER, JSON.stringify({ spared: reach.spared, drafts: reach.drafts }))
}

/** A write of the calculation's save: refused once another save holds the run. */
export function heldToSave<W extends HeaderedWrite<W>>(write: W, token: string): W {
  return write.setHeader(SAVE_HEADER, token)
}

/** heldToSave for one save, as a HoldWrite. */
export function heldToSaveOf(token: string): HoldWrite {
  return (write) => heldToSave(write, token)
}

type DatabaseRefusal = { code?: string; message?: string; hint?: string | null } | null | undefined

/**
 * The run's status when the database refused a door's held write because the
 * run has moved on by now (SALARY_RUN_NOT_OPEN), else null: the door then
 * answers its own "not a draft" refusal, as its check would have. A register
 * write asks its lock again, once, and answers what the lock says now.
 */
export function runNoLongerOpen(error: unknown): string | null {
  const refusal = error as DatabaseRefusal
  return refusal?.code === 'PT409' && refusal.message === 'SALARY_RUN_NOT_OPEN' ? (refusal.hint ?? 'approved') : null
}

/** True when the database refused a calculation's write because another save took the run over. */
export function saveTakenOver(error: unknown): boolean {
  const refusal = error as DatabaseRefusal
  return refusal?.code === 'PT409' && refusal.message === 'SALARY_RUN_SAVE_TAKEN_OVER'
}
