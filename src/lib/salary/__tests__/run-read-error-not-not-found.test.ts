/**
 * The salary run doors read the run first. A read that failed for a moment
 * answered SALARY_RUN_NOT_FOUND, so a person or an agent was told the run
 * does not exist. Each door now answers the failure as its own failure and
 * writes nothing; a run that is really missing is still not found.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { advanceAndBookSalaryRun } from '../book-run'
import { runSalaryCalculation } from '../run-calculation'
import { unapproveSalaryRun } from '../run-status-recall'
import { generateAgiDeclaration } from '../agi/generate-declaration'

const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log } as unknown as Logger

function company(runs: { data: unknown; error?: unknown }) {
  const mock = createTableMockSupabase({ salary_runs: runs, salary_run_employees: { data: [] } })
  const writes = () => mock.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method) || c.table.startsWith('rpc'))
  return { supabase: mock.supabase as never, writes }
}

const doors = {
  book: (supabase: never) => advanceAndBookSalaryRun(supabase, { companyId: 'company-1', userId: 'user-1', salaryRunId: 'run-1', log }),
  calculate: (supabase: never) => runSalaryCalculation({ supabase, companyId: 'company-1', salaryRunId: 'run-1', log, requestId: 'req-1' }),
  unapprove: (supabase: never) => unapproveSalaryRun({ supabase, companyId: 'company-1', userId: 'user-1', log }, 'run-1'),
  agi: (supabase: never) =>
    generateAgiDeclaration({ supabase, companyId: 'company-1', userId: 'user-1', userEmail: null, salaryRunId: 'run-1', log, requestId: 'req-1' }),
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('salary run doors: a failed run read is not "not found"', () => {
  it('advanceAndBookSalaryRun answers SALARY_RUN_BOOK_FAILED', async () => {
    const { supabase, writes } = company({ data: null, error: TIMEOUT })
    expect(await doors.book(supabase)).toMatchObject({ ok: false, code: 'SALARY_RUN_BOOK_FAILED' })
    expect(writes()).toEqual([])
  })

  it('runSalaryCalculation answers DATABASE_ERROR', async () => {
    const { supabase, writes } = company({ data: null, error: TIMEOUT })
    expect(await doors.calculate(supabase)).toMatchObject({ ok: false, code: 'DATABASE_ERROR' })
    expect(writes()).toEqual([])
  })

  it('unapproveSalaryRun answers SALARY_RUN_UNAPPROVE_FAILED', async () => {
    const { supabase, writes } = company({ data: null, error: TIMEOUT })
    expect(await doors.unapprove(supabase)).toMatchObject({ ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' })
    expect(writes()).toEqual([])
  })

  it('generateAgiDeclaration throws the read error', async () => {
    const { supabase, writes } = company({ data: null, error: TIMEOUT })
    await expect(doors.agi(supabase)).rejects.toMatchObject({ code: '57014' })
    expect(writes()).toEqual([])
  })

  it.each(Object.entries(doors))('%s still answers SALARY_RUN_NOT_FOUND for a missing run', async (_name, door) => {
    const { supabase } = company({ data: null })
    expect(await door(supabase)).toMatchObject({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
  })
})
