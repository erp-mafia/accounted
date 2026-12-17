import { createHash } from 'node:crypto'

/**
 * The mark a browser keeps beside its copy of a person's look, to know whose
 * it is: the same for the same person, and nothing that can be turned back
 * into who they are. The route takes a change only from the person it is
 * marked for.
 */
export function lookOwner(userId: string): string {
  return createHash('sha256').update(`look:${userId}`).digest('hex').slice(0, 16)
}
