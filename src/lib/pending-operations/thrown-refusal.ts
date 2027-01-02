/**
 * What an approval answers for an error that was thrown instead of returned
 * as a refusal: the code the registry knows it by, a sentence for the person,
 * and for an agent the English and the way forward. The dispatcher returns it
 * and stores it on the proposal, so the answer and the history say the same.
 *
 * The dispatcher kept the thrown text alone. A storno the registry has a
 * sentence for was answered with "Några uppgifter stämmer inte. Kontrollera
 * fälten och försök igen.", the history showed no reason, and an agent read
 * constraint names.
 *
 * An error nobody knows answers what every unexpected error does, and what
 * our own code said of it. The database's words are for the log.
 */
import { BOOKKEEPING_DATABASE_ERROR, BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { databaseRefusal } from '@/lib/errors/database-refusal'
import { classifyError, getStructuredError, type ErrorClassification } from '@/lib/errors/get-structured-error'
import {
  getErrorMessage,
  isSwedishDatabaseMessage,
  looksLikeUserFacingSwedish,
  openingCode,
  userFacingFailure,
} from '@/lib/errors/get-error-message'
import { DATABASE_CODE, isOutage } from '@/lib/errors/outage'
import { getErrorEntry } from '@/lib/errors/structured-errors'

/** An executor's refusal (ExecutorResult in ./commit), made from an error. */
export interface ErrorRefusal {
  /** Swedish, for the person who approved. */
  error: string
  /** The registry's code; absent for an error it does not know. */
  errorCode?: string
  status: number
  /** The error's details, with message_en and remediation as refusal-answer.ts reads them. */
  data?: Record<string, unknown>
}

/**
 * How Postgres, PostgREST and the connection to them word a failure. What our
 * own functions and triggers raise is not here: those sentences are ours.
 */
const DATABASE_WORDS = new RegExp(
  [
    'no message from the database driver',
    'violates [\\w -]*(?:constraint|security policy)\\b|affected by row-level security',
    'invalid input (?:syntax|value) for\\b|invalid byte sequence|malformed \\w+ literal|syntax error at\\b',
    'value too long for type|(?:int|integer|bigint|field value) out of range|out of range for type|numeric field overflow|division by zero',
    'permission denied (?:to\\b|for (?:table|view|relation|column|sequence|function|schema|database)\\b)|must be owner of\\b|in a read-only transaction',
    '(?:relation|table|type|schema|role|constraint) "[^"]+" (?:does not exist|already exists)|record "\\w+" (?:has no field|is not assigned)',
    '\\bcolumn \\S+(?: of relation \\S+)? does not exist|\\bfunction \\S+\\(.*\\) does not exist|operator does not exist|column reference \\S+ is ambiguous',
    'infinite recursion detected|stack depth limit|out of (?:shared )?memory|No space left',
    'cache lookup failed|(?:missing|unexpected) chunk number|invalid (?:page in block|memory alloc)|tuple concurrently|unrecognized (?:node type|configuration parameter)',
    'could not (?:open (?:relation|file)|read block|write (?:to file|block)|extend file|access status|find tuple|resize shared)',
    'canceling statement due to\\b|deadlock detected|could not (?:serialize access|obtain lock)\\b|current transaction is aborted',
    'terminating connection|connection slots|too many clients|acquiring connection|the database system is\\b',
    'query returned (?:no rows|more than one row)|more than one row returned',
    'JSON object requested|Cannot coerce the result|the schema cache|more than one relationship|cached plan must not',
    '\\bJWT (?:expired|issued at future)|\\bJWSError',
    'TypeError: (?:fetch failed|terminated)|Supabase answered HTTP \\d|Retrying the connection|upstream (?:request|connect|server)|Bad Gateway|Gateway Time-?out|<(?:!DOCTYPE|html)\\b',
  ].join('|'),
  'i',
)

/**
 * The SQLSTATEs our own functions and triggers raise a refusal under. What
 * Postgres itself says under them is in DATABASE_WORDS, so any other text is
 * ours. Under every other SQLSTATE a text is taken for the database's.
 */
const RAISED_UNDER = /^(?:P000[1-3]|PT409|23[0-9A-Z]{3}|40001|42501|5500[06]|55P03)$/

/** What BookkeepingDatabaseError and dbError put before the text the database answered. */
const WRAPPED = /^Database (?:error|operation "\w+" failed)(?:: |$)/

/**
 * A text without the database's words: what our own code said before them
 * ("Kunde inte läsa banktransaktionen: invalid input syntax ..." keeps its
 * first half), or null when it said nothing. A text these words are not in is
 * judged by its SQLSTATE; one that was wrapped without any is not ours, but
 * for its Swedish, which Postgres does not speak.
 */
export function withoutDatabaseWords(text: string, sqlstate?: string): string | null {
  const answered = text.replace(WRAPPED, '')
  const found = answered.search(DATABASE_WORDS)
  if (found !== -1) {
    const end = answered.slice(0, found).lastIndexOf(': ')
    return end > 0 ? `${answered.slice(0, end)}.` : null
  }
  if (sqlstate === undefined ? answered === text : RAISED_UNDER.test(sqlstate)) return answered || null
  const [said = '', ...rest] = answered.split(': ')
  if (!isSwedishDatabaseMessage(said)) return null
  return rest.length > 0 ? `${said}.` : said
}

/** Two words in a row that are no name. A code, a number, a name or a list of accounts has none. */
const WORDS = /\b(?:[a-z]{2,}\s+[A-Za-z]{2,}|[A-Za-z]{2,}\s+[a-z]{2,})/

/** Whether a text is, or can be, the database's in a wording not listed: it speaks, but not Swedish. */
function isForeign(text: string, speaks = WORDS): boolean {
  // A value it quotes can be Swedish.
  const said = text.replace(/"[^"]*"/g, '')
  return speaks.test(said) && !looksLikeUserFacingSwedish(said)
}

/** Our own words that a call failed: after their colon stands what it answered. */
const FAILED_CALL = /^[^]*?\b(?:failed|could not|unable to|unreadable|kunde inte|misslyckades)\b(?:(?!\. )[^:])*(?=: )/i

/** A text without the answer of the call it says has failed, unless that is Swedish or a code. */
function withoutAnswer(text: string): string {
  const said = FAILED_CALL.exec(text)?.[0]
  return said !== undefined && isForeign(text.slice(said.length)) ? `${said}.` : text
}

/** What a person can read of a text: its Swedish, without the database's words, or null. */
function swedishSentence(text: string): string | null {
  const own = withoutDatabaseWords(text)
  const said = own === null ? null : withoutAnswer(own)
  return said !== null && looksLikeUserFacingSwedish(said) ? said : null
}

/** The class of a connection failure, for an answer that never came and so has no SQLSTATE of its own. */
const NO_ANSWER = '08000'

/** The text an error came with and its SQLSTATE, when it has one. */
function answeredText(err: unknown): { text: string; sqlstate?: string } {
  // Without its SQLSTATE nobody can tell whose text it is.
  if (err instanceof BookkeepingDatabaseError) return { text: err.cause ?? '', sqlstate: err.pgCode ?? NO_ANSWER }
  const { code, outage } = (err ?? {}) as { code?: unknown; outage?: unknown }
  const text = getStructuredError(err).message_en
  if (typeof code === 'string' && DATABASE_CODE.test(code)) return { text, sqlstate: code }
  // dbError marks the one, the other is a supabase-js answer as it came.
  return outage === true || (!(err instanceof Error) && isOutage(err)) ? { text, sqlstate: NO_ANSWER } : { text }
}

/** What our own code said of an error, or null when its text is the database's. */
function ownWords(err: unknown): string | null {
  const { text, sqlstate } = answeredText(err)
  const own = withoutDatabaseWords(text, sqlstate)
  // Rethrown in a sentence of ours, a text has lost its SQLSTATE.
  return own !== null && sqlstate === undefined ? withoutAnswer(own) : own
}

/** The registered code a text opens with, or null. */
function raisedCode(text: string): string | null {
  const code = openingCode(text.replace(WRAPPED, ''))
  return code !== undefined && getErrorEntry(code) ? code : null
}

/** The refusal for an error nobody knows. */
function unknownRefusal(err: unknown): ErrorRefusal {
  const { text, sqlstate } = answeredText(err)
  const own = ownWords(err)
  // Our functions raise English around Swedish names, so theirs is judged on its words.
  const isSwedish = sqlstate === undefined ? (said: string) => looksLikeUserFacingSwedish(said) && !isForeign(said) : isSwedishDatabaseMessage
  if (own !== null && isSwedish(own)) return { error: own, status: 500 }
  // What every unexpected error answers, unless the app has a sentence for
  // this one. Its own text back is none: that was judged above.
  const unexpected = getErrorMessage(null, { statusCode: 500 })
  const answer = userFacingFailure(err, unexpected)
  const said = answer === text ? unexpected : (swedishSentence(answer) ?? unexpected)
  // The app's sentence for an SQLSTATE alone asks for a field or a permission,
  // and an approval has neither; that the row is there already (23505) holds.
  const code = (err as { code?: unknown } | null)?.code
  const error = code !== '23505' && said === getErrorMessage({ code, message: '' }) ? unexpected : said
  const english = own ?? getErrorMessage(error === unexpected ? null : err, { statusCode: 500, locale: 'en' })
  // A sentence the app has in Swedish alone says more than a general English one.
  return { error, status: 500, ...(english === error ? {} : { data: { message_en: english } }) }
}

/** The codes that say no more than that something failed: an error that has one is an error nobody knows. */
const UNKNOWN_CODES = new Set(['UNKNOWN_ERROR', 'INTERNAL_ERROR'])

/** The codes classifyError also answers from nothing but an SQLSTATE or a word in the text. */
const GUESSED_CODES = new Set(['TRANSIENT_ERROR', 'VALIDATION_ERROR', 'FORBIDDEN', 'NOT_FOUND'])

/** Whether the error is what its code says: it carries the code, a sentence of its own or the fields at fault. */
function isNamed(err: unknown, { code, details, message_sv }: ErrorClassification): boolean {
  if (!getErrorEntry(code) || UNKNOWN_CODES.has(code)) return false
  return (
    !GUESSED_CODES.has(code) ||
    message_sv !== undefined ||
    Array.isArray(details?.issues) ||
    (err as { code?: unknown } | null)?.code === code
  )
}

/** The refusal for an error the registry knows, or null for any other. */
export function knownRefusal(err: unknown): ErrorRefusal | null {
  const classified = classifyError(err)
  const named = isNamed(err, classified)
  // Some of our database functions raise a registered code as their text
  // ("CODE: detail"), which classifyError reads under PT409 alone. An engine
  // error without its SQLSTATE left the code out on purpose: the busy answer
  // invites a retry, and a storno may stand (storno-service.ts).
  const { text, sqlstate } = answeredText(err)
  const raised = !named || (classified.code === BOOKKEEPING_DATABASE_ERROR && sqlstate !== NO_ANSWER) ? raisedCode(text) : null
  if (raised !== null) {
    const { message_sv, message_en, httpStatus, remediation } = getErrorEntry(raised)!
    return { error: message_sv, errorCode: raised, status: httpStatus, data: { message_en, ...(remediation ? { remediation } : {}) } }
  }
  if (!named) return null

  // The error's own sentences, as the tool would have answered them had it
  // not been staged. The registry's where the text is the database's or in
  // the other language, or where it is what the code was read from.
  const entry = getErrorEntry(classified.code)!
  const said = getStructuredError(err)
  const written = classified.message_en !== undefined
  const english = written ? withoutDatabaseWords(classified.message_en!) : ownWords(err)
  const ownEnglish =
    english !== null &&
    english !== said.message_sv &&
    (written || (databaseRefusal(text) === null && openingCode(english) === undefined && !looksLikeUserFacingSwedish(english)))
  return {
    error: swedishSentence(said.message_sv) ?? entry.message_sv,
    errorCode: classified.code,
    status: entry.httpStatus,
    data: {
      ...(ownDetails(classified.details ?? {}, entry.httpStatus === 500) as Record<string, unknown>),
      message_en: ownEnglish ? english : entry.message_en,
      ...(said.remediation ? { remediation: said.remediation } : {}),
    },
  }
}

/** The refusal for any thrown error. */
export function thrownRefusal(err: unknown): ErrorRefusal {
  return knownRefusal(err) ?? unknownRefusal(err)
}

/** Why it failed, in English and without its full stop, for a longer sentence written to an agent. */
export function thrownReason(err: unknown): string {
  const { error, data } = thrownRefusal(err)
  const reason = typeof data?.message_en === 'string' ? data.message_en : error
  // The general sentence says to try again; the longer one knows better.
  if (reason === getErrorMessage(null, { statusCode: 500, locale: 'en' })) return 'an unexpected error'
  return reason.replace(/\.$/, '')
}

/** The same for a person, in Swedish and with its full stop. */
export function thrownReasonSv(err: unknown): string {
  const { error } = thrownRefusal(err)
  return /[.!?]$/.test(error) ? error : `${error}.`
}

/** Letters and a space: anything but a code, one word or a list of accounts. */
const SPEECH = /[a-z][^]*\s|\s[^]*[a-z]/i

/**
 * What is surely ours of the text of something that broke, which can hold the
 * database's words in any wording: the text up to its first part that is not
 * Swedish ("Kunde inte spara: could not ..." keeps its first half), or null
 * when it opens with one.
 */
function surelyOwn(text: string): string | null {
  const parts = text.split(': ')
  if (isForeign(parts[0], SPEECH)) return null
  const foreign = parts.findIndex((_, i) => isForeign(parts.slice(i).join(': '), SPEECH))
  if (foreign === -1) return text
  return foreign === 0 ? null : `${parts.slice(0, foreign).join(': ')}.`
}

/** What a refusal's details call the text of the error behind it. */
const CAUSE_TEXT = new Set(['reason', 'message', 'error'])

/** A refusal's details without the database's words: a text of them keeps what our own code said first, or goes. */
function ownDetails(value: unknown, broke: boolean, name = ''): unknown {
  if (typeof value === 'string') {
    const own = value === '' ? value : withoutDatabaseWords(value)
    return (own !== null && broke && CAUSE_TEXT.has(name) ? surelyOwn(own) : own) ?? undefined
  }
  if (Array.isArray(value)) return value.map((item) => ownDetails(item, broke, name)).filter((item) => item !== undefined)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, ownDetails(item, broke, key)]).filter(([, item]) => item !== undefined),
  )
}

/**
 * An executor's refusal without the database's words, for one that returned
 * the text of a failed write as its sentence or in its details: what our code
 * said before them, else the registry's sentence for the code, else what an
 * error nobody knows answers. Any other refusal comes back as it is.
 *
 * A 500 says that something of ours broke, so its text can be the database's
 * in words not listed. A 502 or a 503 names another party, whose reason stays.
 */
export function withoutDatabaseText<
  R extends { error?: string; errorCode?: string; status?: number; data?: Record<string, unknown> },
>(refusal: R): R {
  if (!refusal.error) return refusal
  const entry = refusal.errorCode && !UNKNOWN_CODES.has(refusal.errorCode) ? getErrorEntry(refusal.errorCode) : undefined
  const broke = (refusal.status ?? entry?.httpStatus) === 500
  const details = refusal.data && (ownDetails(refusal.data, broke) as Record<string, unknown>)
  const cleaned = JSON.stringify(details) === JSON.stringify(refusal.data) ? refusal : { ...refusal, data: details }
  const listed = withoutDatabaseWords(refusal.error)
  const own = listed !== null && broke ? surelyOwn(listed) : listed
  if (own === refusal.error) return cleaned
  if (entry) return { ...cleaned, error: (own && swedishSentence(own)) || entry.message_sv }
  // Its English can be ours, and there is no code to say it better.
  if (own === null && listed === refusal.error) {
    const said = withoutAnswer(refusal.error)
    return said === refusal.error ? cleaned : { ...cleaned, error: said }
  }
  const { error, data } = unknownRefusal(own ?? refusal.error)
  return { ...cleaned, error, ...(data || details ? { data: { ...data, ...details } } : {}) }
}
