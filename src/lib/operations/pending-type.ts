import type { IndexedOperation } from './indexed-operation'
import { ALL_INDEXED_OPERATIONS } from './operation-index'

const byPendingType = new Map<string, IndexedOperation>()
for (const op of ALL_INDEXED_OPERATIONS) {
  const pendingType = op.mcp?.stage?.pendingType
  if (pendingType) byPendingType.set(pendingType, op)
}

/** The operation an approved pending operation of this type runs, if any; load() brings it. */
export function operationForPendingType(pendingType: string): IndexedOperation | undefined {
  return byPendingType.get(pendingType)
}
