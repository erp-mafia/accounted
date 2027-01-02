import { z } from 'zod'

export type JsonSchema = Record<string, unknown>

/**
 * Zod's JSON Schema, trimmed for a tool definition: no $schema header, no
 * regex spelled out next to a `format` that already says it (uuid), no
 * MAX_SAFE_INTEGER bounds, a nullable scalar as one node, no `type: string`
 * on propertyNames (a key is always a string), and closed objects so an
 * agent's stray key is refused rather than ignored.
 */
export function toolInputSchema(input: z.ZodTypeAny): JsonSchema {
  const raw = z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' }) as JsonSchema
  delete raw.$schema
  return compact(raw) as JsonSchema
}

const COMPOSITE_KEYWORDS = ['enum', 'const', 'anyOf', 'oneOf', 'allOf'] as const

/**
 * `.nullable()` on a plain scalar comes out as anyOf [X, {type: 'null'}];
 * the same schema is X with type [X.type, 'null'], a node shorter in every
 * tools/list. Left alone when X lists values (an enum's values would then
 * refuse the null) or composes further.
 */
function foldNullable(obj: Record<string, unknown>): Record<string, unknown> {
  const options = obj.anyOf
  if (!Array.isArray(options) || options.length !== 2) return obj
  const isNull = (o: unknown) =>
    typeof o === 'object' && o !== null && (o as Record<string, unknown>).type === 'null' && Object.keys(o).length === 1
  const other = (isNull(options[0]) ? options[1] : isNull(options[1]) ? options[0] : null) as Record<string, unknown> | null
  if (!other || typeof other.type !== 'string' || COMPOSITE_KEYWORDS.some((k) => k in other)) return obj
  const { anyOf: _anyOf, ...rest } = obj
  return { ...other, ...rest, type: [other.type, 'null'] }
}

export const jsonType = (value: unknown) => (value === null ? 'null' : typeof value)

/**
 * A multi-value literal (`z.literal([0, 0.06, null])`) and a nullable enum
 * come out as a bare `enum` with no `type`. Every enum or const names the
 * types of its values: MCP clients send a parameter whose type they cannot
 * read as a string (default_vat_rate 0 arrived as "0" and was refused, agent
 * feedback seq 1088767), and a connector directory review refuses a property
 * without a type (strict-schemas.test.ts walks every tool for it).
 */
function typeEnum(obj: Record<string, unknown>): Record<string, unknown> {
  if (obj.type !== undefined) return obj
  const values = Array.isArray(obj.enum) ? obj.enum : 'const' in obj ? [obj.const] : null
  if (!values) return obj
  const types = [...new Set(values.map(jsonType))]
  if (!types.every((t) => ['number', 'boolean', 'string', 'null'].includes(t))) return obj
  return { type: types.length === 1 ? types[0] : types, ...obj }
}

function compact(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compact)
  if (typeof node !== 'object' || node === null) return node
  const obj = typeEnum(foldNullable({ ...(node as Record<string, unknown>) }))
  if (typeof obj.format === 'string' && typeof obj.pattern === 'string') delete obj.pattern
  if (obj.maximum === Number.MAX_SAFE_INTEGER) delete obj.maximum
  if (obj.minimum === Number.MIN_SAFE_INTEGER) delete obj.minimum
  const names = obj.propertyNames as Record<string, unknown> | undefined
  if (names && typeof names === 'object' && names.type === 'string') {
    const { type: _string, ...rest } = names
    obj.propertyNames = rest
  }
  if (obj.type === 'object' && obj.properties && obj.additionalProperties === undefined) {
    obj.additionalProperties = false
  }
  for (const [k, v] of Object.entries(obj)) obj[k] = compact(v)
  return obj
}

/**
 * The operation's output as a read tool's outputSchema. Left open at every
 * level: clients cache tools/list and validate responses against it, so a
 * closed object would make every connected session refuse a response the
 * moment the resource gains a field (output-schema.test.ts).
 */
export function toolOutputSchema(output: z.ZodTypeAny): JsonSchema {
  const raw = z.toJSONSchema(output, { io: 'output', unrepresentable: 'any' }) as JsonSchema
  delete raw.$schema
  return open(raw) as JsonSchema
}

function open(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(open)
  if (typeof node !== 'object' || node === null) return node
  const obj = { ...(node as Record<string, unknown>) }
  if (obj.additionalProperties === false) delete obj.additionalProperties
  for (const [k, v] of Object.entries(obj)) obj[k] = open(v)
  return obj
}
