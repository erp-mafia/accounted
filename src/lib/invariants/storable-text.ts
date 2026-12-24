/**
 * Text from outside, made into text the database can hold.
 *
 * Postgres holds no U+0000, in text or in jsonb (22P05, "unsupported Unicode
 * escape sequence"), and PostgREST reads no half of a surrogate pair
 * (PGRST102, "Empty or invalid json"). One such character has the whole write
 * refused. Mails, the text layer of a PDF, bank files and other programs'
 * APIs all carry them now and then: a receipt, an invoice or a page is then
 * missing from the books, though nothing is wrong with it.
 *
 * The other control characters go too. Postgres takes them, but they are
 * never content: they do not show and they break copy and paste. Tab, line
 * feed and carriage return stay.
 *
 * This is the text that is read, searched and listed: a subject, a mail's
 * text, a file name. The original is another matter and is archived exactly
 * as it came, never through this rule.
 *
 * A door puts a sender's words through it as they come in, so what it stores,
 * looks rows up by and hands on is one text; a guard holds the next door to it
 * (scripts/checks/one-definition/sender-words-storable.mjs). Not the database
 * clients, for every write at once: a write the database refuses would become
 * a changed one that nobody is told of, also where the text is an original
 * kept beside its hash, and a fault there would be a fault in every write.
 */

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
/** Only half a pair: with the u flag a whole pair is one character, outside this range. */
const HALF_SURROGATE_PAIR = /[\uD800-\uDFFF]/gu

/** The text without control characters, and with U+FFFD for each half of a surrogate pair. */
export function storableText(text: string): string {
  return text.replace(CONTROL_CHARACTERS, '').replace(HALF_SURROGATE_PAIR, '\uFFFD')
}

/** The same for every string in a JSON value, object keys included; other values are as they were. */
export function storableJson<T>(value: T): T {
  if (typeof value === 'string') return storableText(value) as T
  if (Array.isArray(value)) return value.map((item) => storableJson(item)) as T
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [storableText(key), storableJson(item)])) as T
  }
  return value
}
