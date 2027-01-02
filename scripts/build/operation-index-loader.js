/**
 * Turbopack loader: src/lib/operations/operation-index.ts in a production
 * build. The module written in the repo makes the index from the registry,
 * which loads every operation. The build makes the same index from the rows
 * scripts/generate-operation-index.ts wrote just before it (package.json
 * prebuild), which loads none. next.config.ts applies the loader when those
 * rows are there. Tests, scripts, tsc and `next dev` read the module as
 * written.
 */
'use strict'

// A Turbopack (webpack) loader is loaded with require(): CommonJS by contract.
module.exports = function operationIndexLoader() {
  return `import { FILES, ROWS } from './_generated/operation-index.js'
import { builtOperationIndex } from './built-operation-index'

const index = builtOperationIndex(ROWS, FILES)

export const ALL_INDEXED_OPERATIONS = index.ALL_INDEXED_OPERATIONS
export const INDEXED_OPERATIONS = index.INDEXED_OPERATIONS
`
}
