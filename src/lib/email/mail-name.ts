import { unlinkable } from '@/lib/email/send-agent-summary'

const MAX_NAME_LENGTH = 60
/** Eight digits or more, whatever stands between them but a letter: a phone number, and longer than the number of an off-the-shelf company. */
const PHONE_LENGTH_NUMBER = /[+(]?\p{Nd}(?:[^\p{L}\p{Nd}]*\p{Nd}){7,}/gu
/** No sender, no company and no bank is called that. */
const THE_AUTHORITY = /skatteverket/gi

/**
 * A name as a mail with a link may carry it, when somebody sends it in our
 * name to a person outside their company: one short line, not the authority's name,
 * with no phone number and nothing that a mail client makes a link of. A name
 * is whatever its owner wrote; the one address to turn to is the mail's own.
 */
export function mailName(name: string): string {
  const line = name.normalize('NFKC').replace(/[\p{C}\s]+/gu, ' ').replace(THE_AUTHORITY, '…').replace(PHONE_LENGTH_NUMBER, '…').trim()
  return unlinkable(line.length > MAX_NAME_LENGTH ? `${line.slice(0, MAX_NAME_LENGTH - 1).trimEnd()}…` : line)
}
