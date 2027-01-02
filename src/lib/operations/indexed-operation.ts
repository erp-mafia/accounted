import type { ApiKeyScope } from '@/lib/auth/api-keys'
import type { PendingOperationType } from '@/types'
import { toolInputSchema, toolOutputSchema, type JsonSchema } from './tool-schema'
import type { AnyOperation, OperationMcpBinding } from './types'

/** The tool an operation becomes, as far as it is plain data. */
export interface IndexedToolBinding {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  /** Of what answers with the operation's output: a read and a direct write. A staged write answers the staged envelope. */
  outputSchema?: JsonSchema
  visibility?: OperationMcpBinding['visibility']
  keywords?: string[]
  hints?: OperationMcpBinding['hints']
  direct?: true
  stage?: { pendingType: PendingOperationType }
}

/**
 * What the machine doors read of an operation before anyone calls it: enough
 * to list its tool, search it, describe it and decide who may call it. All of
 * it is JSON, so a production build writes it down once
 * (scripts/generate-operation-index.ts) and a server starts without loading
 * an operation; load() brings the operation itself, its rules and its run().
 */
export interface IndexedOperationData {
  id: string
  kind: AnyOperation['kind']
  scope: ApiKeyScope
  mcp?: IndexedToolBinding
  /** The write stages through its v1 door without having a tool (types.ts v1Stage). */
  v1Stage?: true
}

export interface IndexedOperation extends IndexedOperationData {
  load(): Promise<AnyOperation>
}

/** Drops what is undefined, so the entry equals what JSON keeps of it. */
function defined<T extends object>(entry: T): T {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)) as T
}

function indexedBinding(op: AnyOperation, binding: OperationMcpBinding): IndexedToolBinding {
  return defined<IndexedToolBinding>({
    name: binding.name,
    title: binding.title,
    description: binding.description ?? op.docs.summary,
    inputSchema: toolInputSchema(op.input),
    outputSchema: op.kind === 'read' || binding.direct ? toolOutputSchema(op.output) : undefined,
    visibility: binding.visibility,
    keywords: binding.keywords,
    hints: binding.hints,
    direct: binding.direct,
    stage: binding.stage && { pendingType: binding.stage.pendingType },
  })
}

export function operationIndexData(op: AnyOperation): IndexedOperationData {
  return defined<IndexedOperationData>({
    id: op.id,
    kind: op.kind,
    scope: op.scope,
    mcp: op.mcp && indexedBinding(op, op.mcp),
    v1Stage: op.v1Stage ? true : undefined,
  })
}

/** An operation that is loaded already, in the index's shape. */
export function indexOperation(op: AnyOperation): IndexedOperation {
  return { ...operationIndexData(op), load: async () => op }
}
