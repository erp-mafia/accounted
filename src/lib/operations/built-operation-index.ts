import type { IndexedOperation, IndexedOperationData } from './indexed-operation'
import { isOperationGroupOn, type OperationGroup } from './operation-groups'
import type { AnyOperation } from './types'

/** One operation of the written index: its switch's group, the file and the export that hold it, and what is known of it unloaded. */
export type OperationIndexRow = readonly [
  group: OperationGroup,
  file: string,
  exportName: string,
  data: IndexedOperationData,
]

/** What imports each file of lib/operations that defines an operation. */
export type OperationFiles = Readonly<Record<string, () => Promise<Record<string, unknown>>>>

async function loadOperation(files: OperationFiles, [, file, exportName, { id }]: OperationIndexRow): Promise<AnyOperation> {
  const exported = (await files[file]())[exportName] as AnyOperation | readonly AnyOperation[] | undefined
  const operation = Array.isArray(exported) ? exported.find((op: AnyOperation) => op.id === id) : exported
  if (operation?.id !== id) throw new Error(`The operation index names ${file}.${exportName} for ${id}, and it is not there`)
  return operation
}

/**
 * The operation index (./operation-index.ts) from the rows a build wrote
 * down, which is what a production server runs on
 * (scripts/build/operation-index-loader.js). The switches are read here, when
 * the server starts, and not when the index was written.
 */
export function builtOperationIndex(rows: readonly OperationIndexRow[], files: OperationFiles) {
  const entries = rows.map((row) => {
    const operation: IndexedOperation = { ...row[3], load: () => loadOperation(files, row) }
    return { group: row[0], operation }
  })
  return {
    ALL_INDEXED_OPERATIONS: entries.map(({ operation }) => operation),
    INDEXED_OPERATIONS: entries.filter(({ group }) => isOperationGroupOn(group)).map(({ operation }) => operation),
  }
}
