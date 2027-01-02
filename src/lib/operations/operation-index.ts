import { indexOperation, type IndexedOperation } from './indexed-operation'
import { isOperationGroupOn } from './operation-groups'
import { OPERATION_GROUPS } from './registry'

/**
 * The operations as the machine doors know them without loading them
 * (./indexed-operation.ts).
 *
 * This copy is made from the registry itself and is what tests, scripts, tsc
 * and `next dev` read. In a production build next.config.ts puts
 * ./built-operation-index.ts in its place, over the same entries written down
 * by `npm run operations:index` (package.json prebuild): load() then imports
 * the one file its operation is defined in, and a server starts without the
 * operation files and their schemas. operation-index.test.ts holds the two to
 * the same entries, and CI checks that its build took the written ones.
 */
const GROUPS = OPERATION_GROUPS.map(([group, operations]) => [group, operations.map(indexOperation)] as const)

/** Every operation defined, discoverable or not (registry.ts ALL_OPERATIONS). */
export const ALL_INDEXED_OPERATIONS: readonly IndexedOperation[] = GROUPS.flatMap(([, operations]) => operations)

/** The operations the machine doors serve: those whose group's switch is on when this module loads. */
export const INDEXED_OPERATIONS: readonly IndexedOperation[] = GROUPS.flatMap(([group, operations]) =>
  isOperationGroupOn(group) ? operations : [],
)
