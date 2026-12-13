/**
 * The proposal queue's events (lib/events/types.ts, pending_operation.*):
 * created when a proposal is staged, then one of approved, rejected and
 * failed when it ends. Which of the three is the task state's to say
 * (./task-state.ts). They are public events (lib/webhooks/public-events.ts):
 * what a payload carries here is what a webhook receiver and the event feed
 * get, minus the user id, so it holds ids and state and never any text.
 *
 * Every write that stages or ends a proposal calls one of these once the
 * write has succeeded, with the rows it really changed: a lost claim, a
 * failed write and a release back to 'pending' send nothing.
 * __tests__/event-sites.test.ts fails a write that calls neither.
 *
 * The write stands whatever happens to its event: an emit that fails is
 * logged, never thrown.
 */
import { mapWithConcurrency } from '@/lib/concurrency'
import { eventBus } from '@/lib/events'
import type { CoreEvent, PendingOperationEventPayload } from '@/lib/events/types'
import { createLogger } from '@/lib/logger'
import type { PendingOperation, PendingOperationStatus } from '@/types'
import { pendingOperationTaskState, type PendingOperationTaskState, type TaskStateSource } from './task-state'

const log = createLogger('pending-operations/events')

/** A sweep can end many proposals at once, and each emit waits for its handlers' writes. */
const EMIT_CONCURRENCY = 5

/**
 * The columns an event is built from. An UPDATE that ends proposals asks for
 * them back in its own .select(), spelled out there so the schema guard
 * (tests/schema) can check them.
 */
export type ProposalRow = Pick<
  PendingOperation,
  'id' | 'company_id' | 'user_id' | 'operation_type' | 'risk_level' | 'actor_type' | 'actor_id'
>

/** What the write that ended the proposals stored. */
export interface ProposalOutcome extends TaskStateSource {
  status: Exclude<PendingOperationStatus, 'pending' | 'committing'>
  resolved_at: string
  rejection_category?: PendingOperation['rejection_category']
}

const EVENT_OF_TASK_STATE = {
  working: null,
  completed: 'pending_operation.approved',
  cancelled: 'pending_operation.rejected',
  failed: 'pending_operation.failed',
} as const satisfies Record<PendingOperationTaskState, CoreEvent['type'] | null>

/** pending_operation.created, one per staged row. */
export async function emitProposalsCreated(rows: ReadonlyArray<ProposalRow & Pick<PendingOperation, 'created_at'>> | null): Promise<void> {
  await emitPerRow(rows, (row) => ({
    type: 'pending_operation.created',
    payload: { ...payloadOf(row, { status: 'pending' }, row.user_id), createdAt: row.created_at },
  }))
}

/**
 * pending_operation.approved, .rejected or .failed, one per row the write
 * changed. `decidedBy` is the person who approved or rejected; without one
 * (a sweep, the system) the event goes under the person who staged it.
 */
export async function emitProposalsResolved(
  rows: ReadonlyArray<ProposalRow> | null,
  outcome: ProposalOutcome,
  decidedBy?: string,
): Promise<void> {
  const type = EVENT_OF_TASK_STATE[pendingOperationTaskState(outcome)]
  if (!type) return
  await emitPerRow(rows, (row) => ({
    type,
    payload: {
      ...payloadOf(row, outcome, decidedBy ?? row.user_id),
      resolvedAt: outcome.resolved_at,
      rejectionCategory: outcome.rejection_category ?? null,
    },
  }))
}

function payloadOf(
  row: ProposalRow,
  state: TaskStateSource & { status: PendingOperationStatus },
  userId: string,
): PendingOperationEventPayload {
  return {
    operationId: row.id,
    operationType: row.operation_type,
    status: state.status,
    taskState: pendingOperationTaskState(state),
    riskLevel: row.risk_level,
    actorType: row.actor_type,
    actorId: row.actor_id ?? null,
    userId,
    companyId: row.company_id,
  }
}

async function emitPerRow<T extends ProposalRow>(rows: ReadonlyArray<T> | null, eventOf: (row: T) => CoreEvent): Promise<void> {
  await mapWithConcurrency(rows ?? [], EMIT_CONCURRENCY, async (row) => {
    try {
      await eventBus.emit(eventOf(row))
    } catch (error: unknown) {
      log.warn('a pending operation event was not delivered', {
        operationId: row?.id,
        companyId: row?.company_id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })
}
