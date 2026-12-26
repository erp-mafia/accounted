/**
 * The fields of a write request its endpoint does not have.
 *
 * A body schema that is not strict drops a key it does not declare, so a
 * misspelt or misplaced field (`start` for `start_time`) answered 200 with
 * nothing saved from it, and its sender had no way to see that. Refusing the
 * request would break callers the API has served so far, which a dated version
 * promises not to do (lib/docs/content/versioning.ts), so withApiV1 names the
 * fields in `meta.warnings` instead. A strict schema still refuses them.
 *
 * What an endpoint knows is the body schema it registers, which is the one it
 * parses: `__tests__/openapi-request-schemas.test.ts` holds the two together.
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { ResponseWarning } from './response'

export const UNKNOWN_FIELDS_IGNORED = 'UNKNOWN_FIELDS_IGNORED'

/** Most fields one warning lists as data, and the most its sentence spells out. */
const MAX_LISTED = 100
const MAX_IN_MESSAGE = 10
/** Most of one key a name repeats: a key is the sender's own text, of any length. */
const MAX_KEY_LENGTH = 100

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A key of the body as the answer can carry it. The answer is stored for a
 * retry, and Postgres stores neither a NUL nor half of a surrogate pair: the
 * idempotency key would never settle, and a retry would write again.
 */
function keyName(key: string): string {
  const name = key.length > MAX_KEY_LENGTH ? `${key.slice(0, MAX_KEY_LENGTH)}...` : key
  return name.toWellFormed().replace(/[\u0000-\u001f\u007f]/g, '\uFFFD')
}

function collect(schema: z.ZodType, value: unknown, at: string, found: Set<string>): void {
  // Only an object or a list can carry a field, so the scalars stop here.
  if (typeof value !== 'object' || value === null) return

  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) {
    collect(schema.unwrap() as z.ZodType, value, at, found)
  } else if (schema instanceof z.ZodPipe) {
    // z.preprocess may read or rename keys before its schema sees them:
    // nothing certain can be said about those. A .transform() runs after.
    if (!(schema.in instanceof z.ZodTransform)) collect(schema.in as z.ZodType, value, at, found)
  } else if (schema instanceof z.ZodUnion) {
    // The option that took the value is the first one it fits, as in a parse.
    const taken = (schema.options as z.ZodType[]).find((option) => option.safeParse(value).success)
    if (taken) collect(taken, value, at, found)
  } else if (schema instanceof z.ZodArray) {
    if (Array.isArray(value)) for (const item of value) collect(schema.element as z.ZodType, item, `${at}[]`, found)
  } else if (schema instanceof z.ZodRecord) {
    for (const [key, item] of Object.entries(value)) collect(schema.valueType as z.ZodType, item, `${at}.${keyName(key)}`, found)
  } else if (schema instanceof z.ZodObject && isPlainObject(value)) {
    const shape = schema.shape as Record<string, z.ZodType>
    const dropsUnknown = schema.def.catchall === undefined
    for (const [key, item] of Object.entries(value)) {
      const name = at ? `${at}.${keyName(key)}` : keyName(key)
      if (Object.hasOwn(shape, key)) collect(shape[key]!, item, name, found)
      else if (dropsUnknown) found.add(name)
    }
  }
}

/**
 * The fields of `body` that `schema` drops, each once: `days[].start` for a
 * field on the items of a list. An endpoint without a body schema reads no
 * body, so every field sent to it is ignored.
 */
export function ignoredFields(schema: z.ZodType | undefined, body: unknown): string[] {
  const found = new Set<string>()
  collect(schema ?? z.object({}), body, '', found)
  return [...found]
}

function ignoredFieldsWarning(fields: string[]): ResponseWarning {
  const named = fields.slice(0, MAX_IN_MESSAGE).join(', ')
  const more = fields.length - MAX_IN_MESSAGE
  return {
    code: UNKNOWN_FIELDS_IGNORED,
    message_sv: `Anropet innehöll fält som slutpunkten inte har: ${named}${more > 0 ? ` och ${more} till` : ''}. De ignorerades, och inget sparades från dem.`,
    message_en: `The request carried fields this endpoint does not have: ${named}${more > 0 ? ` and ${more} more` : ''}. They were ignored, and nothing was saved from them.`,
    remediation: {
      description:
        "Check each field's spelling and place against the endpoint's request body in the API reference (GET /api/v1/openapi.json).",
    },
    details: { ignored_fields: fields.slice(0, MAX_LISTED) },
  }
}

/**
 * The answer with the ignored fields named last in `meta.warnings`. Status and
 * headers are kept. An answer without the `{ data, meta }` envelope (an error,
 * a 204, a file) passes through as it is.
 */
export async function withIgnoredFieldsWarning(response: Response, fields: string[]): Promise<Response> {
  if (fields.length === 0 || !response.ok) return response
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) return response
  const body: unknown = await response.clone().json().catch(() => null)
  if (!isPlainObject(body) || !isPlainObject(body.meta)) return response
  const warnings = Array.isArray(body.meta.warnings) ? body.meta.warnings : []
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return NextResponse.json(
    { ...body, meta: { ...body.meta, warnings: [...warnings, ignoredFieldsWarning(fields)] } },
    { status: response.status, headers },
  )
}
