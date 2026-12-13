import { describe, expect, it } from 'vitest'
import { loadRunWorkedHours } from '../worked-days'

/** Answers the two reads loadRunWorkedHours makes: the window's rows, then the late rows carried to a reader run. */
function client(windowRows: unknown[], lateRows: unknown[]) {
  let call = 0
  return {
    from() {
      const rows = call++ === 0 ? windowRows : lateRows
      const chain: Record<string, unknown> = {}
      for (const name of ['select', 'eq', 'in', 'gte', 'lte', 'order']) chain[name] = () => chain
      chain.range = () => Promise.resolve({ data: rows, error: null })
      return chain
    },
  } as never
}

const WINDOW = { start: '2026-12-01', end: '2026-12-31' }

describe('loadRunWorkedHours', () => {
  it("counts the window's days, leaves out one carried to another run, and adds late days carried here", async () => {
    const hours = await loadRunWorkedHours(
      client(
        [
          { employee_id: 'e1', hours: 8, work_date: '2026-12-02', carried_to_run_id: null },
          { employee_id: 'e1', hours: 7.5, work_date: '2026-12-03', carried_to_run_id: null },
          // Known late and carried to January's run: not this run's.
          { employee_id: 'e1', hours: 6, work_date: '2026-12-04', carried_to_run_id: 'run-jan' },
        ],
        [
          // November's day carried to this run: paid here.
          { employee_id: 'e2', hours: 4, work_date: '2026-11-28', carried_to_run_id: 'run-dec' },
          // In the window and carried here: already counted with the window.
          { employee_id: 'e1', hours: 5, work_date: '2026-12-05', carried_to_run_id: 'run-dec' },
        ],
      ),
      { companyId: 'c1', employeeIds: ['e1', 'e2'], window: WINDOW, readerRunIds: ['run-dec'] },
    )
    expect(Object.fromEntries(hours)).toEqual({ e1: 15.5, e2: 4 })
  })
})
