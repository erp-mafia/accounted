import { AsyncLocalStorage } from 'node:async_hooks'
import { dbError } from '@/lib/errors/db-error'
import { globalSingleton } from '@/lib/global-singleton'

/** A work deadline is a deferral, never an authentication or provider failure. */
export class ExecutionBudgetExceeded extends Error {
  constructor(readonly stage: string, options?: { cause?: unknown }) {
    super(`Execution budget exhausted during ${stage}`, options)
    this.name = 'ExecutionBudgetExceeded'
  }
}

/**
 * What a loop of tries throws when its time runs out: the cut, with what the
 * last try met as its cause. Without it a service that was away the whole time
 * (isOutage, lib/errors/outage.ts) looked like work that was too slow. Any
 * other error is answered as it is.
 */
export function cutWhileRetrying(error: unknown, met: unknown): unknown {
  return error instanceof ExecutionBudgetExceeded && met !== undefined
    ? new ExecutionBudgetExceeded(error.stage, { cause: met })
    : error
}

interface ExecutionBudget {
  deadline: number
  stage: string
  signal: AbortSignal
}

// Clients are singletons. A request-local scope keeps concurrent invocations
// independent without putting mutable deadlines on those shared clients.
// One scope per process, not per module copy (lib/global-singleton.ts): a
// route opens it through its copy of this module, and extension code, which
// lib/init loads from instrumentation.ts, reads it through another.
const budgets = globalSingleton('executionBudgets', () => new AsyncLocalStorage<ExecutionBudget>())

export function currentExecutionBudget(): ExecutionBudget | undefined {
  return budgets.getStore()
}

export function executionBudgetSignal(): AbortSignal | undefined {
  checkExecutionBudget()
  return budgets.getStore()?.signal
}

export function checkExecutionBudget(): void {
  const budget = budgets.getStore()
  if (budget && (budget.signal.aborted || Date.now() >= budget.deadline)) {
    throw new ExecutionBudgetExceeded(budget.stage)
  }
}

export async function withExecutionDeadline<T>(
  deadline: number,
  stage: string,
  operation: () => Promise<T>,
): Promise<T> {
  const parent = budgets.getStore()
  const end = Math.min(deadline, parent?.deadline ?? Infinity)
  if (Date.now() >= end || parent?.signal.aborted) throw new ExecutionBudgetExceeded(stage)
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([parent.signal, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(new ExecutionBudgetExceeded(stage)), end - Date.now())
  try {
    return await budgets.run({ deadline: end, signal, stage }, operation)
  } finally {
    clearTimeout(timer)
    controller.abort(new ExecutionBudgetExceeded(stage))
  }
}

/** Keep the signal attached while callers consume the response body too. */
export async function fetchInExecutionBudget(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  checkExecutionBudget()
  const budget = budgets.getStore()
  const signal = budget
    ? init?.signal ? AbortSignal.any([budget.signal, init.signal]) : budget.signal
    : init?.signal
  try {
    return await fetch(input, { ...init, ...(signal ? { signal } : {}) })
  } catch (error) {
    checkExecutionBudget()
    throw error
  }
}

export interface QueryInExecutionBudgetOptions {
  /**
   * 'defer' reads a statement timeout as this budget running out, as every
   * caller had it before, where that is the caller's own designed handling:
   * cloud backup's cron gives a request that did not answer in time one more
   * try and then fails the night with an alert, and a read of one consent or
   * token row by its key times out only when the whole database stalls,
   * which the flows that resolve a consent wait out like their deadline.
   */
  statementTimeout?: 'defer'
}

/**
 * PostgREST cancellation bounds the request; a cancelled write may have committed.
 *
 * A statement the database cancelled (57014, its statement timeout) is thrown
 * as the database error it is, its code kept, not as this budget running
 * out: the budget's own end is the ExecutionBudgetExceeded checked first. A
 * statement that cannot finish inside its timeout was read as a deferral and
 * tried again, run after run, without a word.
 */
export async function queryInExecutionBudget<T>(
  query: PromiseLike<T> & { abortSignal?: (signal: AbortSignal) => unknown },
  options: QueryInExecutionBudgetOptions = {},
): Promise<T> {
  checkExecutionBudget()
  const budget = budgets.getStore()
  if (budget) query.abortSignal?.(budget.signal)
  try {
    const result = await query
    // PostgREST normally returns cancellation as { error }, not a rejection.
    checkExecutionBudget()
    const failure = (result as { error?: { code?: string } } | null)?.error
    // Thrown, as before, so that no caller reads it as an empty answer.
    if (budget && failure?.code === '57014') {
      throw options.statementTimeout === 'defer' ? new ExecutionBudgetExceeded(budget.stage) : dbError(failure, budget.stage)
    }
    return result
  } catch (error) {
    checkExecutionBudget()
    throw error
  }
}

/** Do not start a delay that cannot fit; cancellation also removes its timer. */
export async function waitInExecutionBudget(ms: number): Promise<void> {
  checkExecutionBudget()
  const budget = budgets.getStore()
  if (budget && ms >= budget.deadline - Date.now()) throw new ExecutionBudgetExceeded(budget.stage)
  await new Promise<void>((resolve, reject) => {
    const finish = () => { budget?.signal.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, Math.max(0, ms))
    const abort = () => {
      clearTimeout(timer)
      budget?.signal.removeEventListener('abort', abort)
      reject(new ExecutionBudgetExceeded(budget!.stage))
    }
    budget?.signal.addEventListener('abort', abort, { once: true })
  })
  checkExecutionBudget()
}

/** Only for queued work that checks the budget before it eventually starts. */
export async function waitForExecutionTurn<T>(turn: Promise<T>): Promise<T> {
  const budget = budgets.getStore()
  if (!budget) return turn
  checkExecutionBudget()
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new ExecutionBudgetExceeded(budget.stage))
    budget.signal.addEventListener('abort', abort, { once: true })
    turn.then(resolve, reject).finally(() => budget.signal.removeEventListener('abort', abort))
  })
}
