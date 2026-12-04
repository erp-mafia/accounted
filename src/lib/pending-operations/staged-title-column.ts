/**
 * The title_i18n column (./staged-title.ts) on a pending_operations insert.
 *
 * Server-only: it reads the missing-column check beside node:async_hooks
 * (./agent-reason.ts), and every staging path runs on the server.
 */
import { isMissingColumnError } from './agent-reason'
import type { StagedTitleMessage } from './staged-title'

/**
 * The title_i18n column of a row, for a payload to spread: `{}` without a
 * message, so a row staged with a plain-text title never names the column.
 * The schema guard (tests/schema) reads the spread as this one column.
 */
export function titleI18nColumn(message: StagedTitleMessage | null | undefined): { title_i18n?: StagedTitleMessage } {
  return message ? { title_i18n: message } : {}
}

/**
 * The column is not there yet: PostgREST refused it by name (another
 * missing column is the other wrappers' to answer), or named none.
 */
function isMissingTitleColumn(error: { code?: string; message?: string } | null | undefined): boolean {
  return isMissingColumnError(error) && (!error?.message || error.message.includes('title_i18n'))
}

/**
 * Write a row that may carry its title's message. `write` builds the payload
 * with titleI18nColumn(message). The code is live a few minutes before the
 * migration that adds the column runs (it applies after the merge): when
 * PostgREST does not know the column yet, the row is written again without
 * it, and the queue shows that proposal's stored Swedish title.
 */
export async function writeWithTitleMessage<R extends { error: { code?: string } | null }>(
  message: StagedTitleMessage | null | undefined,
  write: (message: StagedTitleMessage | null) => PromiseLike<R>,
): Promise<R> {
  if (!message) return write(null)
  const first = await write(message)
  return isMissingTitleColumn(first.error) ? write(null) : first
}

/**
 * The same for an insert of several rows: `write` adds each row's
 * titleI18nColumn while `withMessages` is true, and the rows are written
 * again without them when the column is not there yet.
 */
export async function writeWithTitleMessages<R extends { error: { code?: string } | null }>(
  write: (withMessages: boolean) => PromiseLike<R>,
): Promise<R> {
  const first = await write(true)
  return isMissingTitleColumn(first.error) ? write(false) : first
}
