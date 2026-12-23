import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

/**
 * The send step's calls and rules (IncomeTaxSkatteverketStatus shows them):
 * the year as the server keeps it, the status check, the upload with its
 * questions, and what stands on the page after each of them. The facts are the
 * server's (src/extensions/general/skatteverket/index.ts, /income-tax/...).
 */

const ROUTES = '/api/extensions/ext/skatteverket/income-tax'

/** Skatteverket's row for the year (Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04 avsnitt 4.3). */
export interface StatusRow {
  raTom: string
  deklarationstyp: string
  status: string
  statusDatum: string | null
}

/** An upload attempt as the overview route answers it. */
export interface Attempt {
  outcome: string
  /** Skatteverket's answer does not say whether the underlag was saved. */
  unclear: boolean
  createdAt: string
  signingUrl: string | null
  /** Skatteverket's own findings, when it refused the underlag. */
  errors: string[] | null
  /** The day Skatteverket opens for the year, when it had not. */
  opensOn: string | null
  /**
   * Whether the year's return has reached Skatteverket since the attempt:
   * waiting says nothing shows that, unknown that Skatteverket has one and
   * it cannot be told whether it is this one (savedUnderlagState).
   */
  state: 'waiting' | 'filed' | 'unknown'
}

/** The year's uploads as the overview route answers them. */
export interface Upload {
  latest: Attempt | null
  latestSaved: Attempt | null
  /** The newest unclear one, unless one saved after it took its place. */
  latestUnclear: Attempt | null
  /** The figures have changed since the saved underlag was built; null when unknown. */
  stale: boolean | null
  /** Why no underlag can be built from today's figures, so `stale` cannot tell; null when one can. */
  refused: string[] | null
}

/** The year as the server has it. */
export interface Overview {
  /** The räkenskapsår's last day, YYYY-MM-DD. */
  raTom: string
  form: 'INK2' | 'INK3'
  stored: {
    current: StatusRow | null
    checkedAt: string
    /** The signed return Skatteverket has, as last seen in the status; null when none was seen. */
    filed: { statusDatum: string | null } | null
  } | null
  upload: Upload
}

/** What the upload route asks about before it sends, and takes back as the answer. */
export interface SendQuestions {
  /** Skatteverket has a return or has decided the tax, or its status could not be read. */
  filed: 'filed' | 'final_tax' | 'unread' | null
  /** The declaration page's own warnings, in Swedish. */
  warnings: string[]
}

/** What a route says went wrong. */
export interface Refusal {
  error?: string
  code?: string
  /** Skatteverket's own findings, when it refused the underlag. */
  errors?: string[]
  /** Connecting to Skatteverket again is the way out, where the code alone does not say so. */
  connect?: boolean
}

export type SendOutcome =
  | { kind: 'saved'; signingUrl: string | null; savedAt: string }
  | { kind: 'refused'; refusal: Refusal }
  /** No answer came: Skatteverket may have the underlag all the same. */
  | { kind: 'lost' }
  | { kind: 'cancelled' }

/** The last send of the visit, until the next one. */
export interface Sent {
  outcome: Exclude<SendOutcome, { kind: 'cancelled' }>
  /** The newest attempt the server listed before it. */
  before: Attempt | null
}

async function bodyOf<T>(res: Response): Promise<T | null> {
  return (await res.json().catch(() => null)) as T | null
}

/** The year as the server has it now; null when there is nothing to show or no answer came. */
export async function readOverview(periodId: string): Promise<Overview | null> {
  try {
    // 404 while the API is off, 422 for a form it does not take: nothing to show.
    const res = await fetch(`${ROUTES}/overview?fiscal_period_id=${periodId}`)
    return res.ok ? ((await bodyOf<{ data?: Overview }>(res))?.data ?? null) : null
  } catch {
    // The step is extra: without its overview the page shows what it showed
    // before, and the SRU download is unaffected.
    return null
  }
}

/** Have the server ask Skatteverket about the year and keep the answer; what went wrong, or null. */
export async function checkStatus(periodId: string): Promise<Refusal | null> {
  try {
    const res = await fetch(`${ROUTES}/status?fiscal_period_id=${periodId}`)
    const json = await bodyOf<Refusal & { data?: unknown }>(res)
    return res.ok && json?.data ? null : (json ?? {})
  } catch {
    // No answer to quote: the panel says that the status could not be fetched.
    return {}
  }
}

/**
 * Send the year's return. `ask` puts the server's questions to the person, and
 * is asked again when the books or Skatteverket's status moved on since the
 * answer: what is confirmed is the texts that were shown.
 */
export async function sendReturn(
  periodId: string,
  ask: (questions: SendQuestions) => Promise<boolean>,
): Promise<SendOutcome> {
  let confirmed: SendQuestions | undefined
  for (;;) {
    let res: Response
    try {
      res = await fetch(`${ROUTES}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fiscal_period_id: periodId, ...(confirmed ? { confirmed } : {}) }),
      })
    } catch {
      // The server may have sent it all the same: the panel says it is unclear.
      return { kind: 'lost' }
    }
    const json = await bodyOf<Refusal & { data?: { signingUrl: string | null; savedAt: string }; confirm?: SendQuestions }>(res)
    if (!json) return { kind: 'lost' }
    if (res.ok) return json.data ? { kind: 'saved', signingUrl: json.data.signingUrl, savedAt: json.data.savedAt } : { kind: 'lost' }
    if (json.code !== 'INCOME_TAX_CONFIRMATION_NEEDED' || !json.confirm) return { kind: 'refused', refusal: json }
    if (!(await ask(json.confirm))) return { kind: 'cancelled' }
    confirmed = json.confirm
  }
}

/** Skatteverket's three statuses, by the key of their words in each language. */
export const STATUS_KEYS: Record<string, 'status_sent_out' | 'status_filed' | 'status_final_tax'> = {
  'Deklaration utskickad': 'status_sent_out',
  'Deklaration inlämnad': 'status_filed',
  'Slutlig skatt fastställd': 'status_final_tax',
}

/** What Skatteverket has for the year: a signed return, or the decided tax. */
export type Received = 'filed' | 'final_tax' | null

export interface FilingView {
  received: Received
  /**
   * Skatteverket waits for the return: its status says "Deklaration
   * utskickad", and no signed return has been seen for the year. Said as "not
   * filed", since Skatteverket's own words read as if the company had sent it.
   */
  notFiled: boolean
  /**
   * A return just signed may be missing from the status. Skatteverket loads
   * it once a night (Tjänstebeskrivning v1.04 avsnitt 4.4) and names no hour,
   * and our own check runs at night too, so neither the day nor the time it
   * was read settles this. True where the status could contradict the
   * signature: no signed return is seen, or an underlag waits beside one.
   */
  filingMayNotShow: boolean
  /** The underlag that waits, or waited, in eget utrymme. */
  saved: Attempt | null
  stale: boolean | null
  /** Why no underlag can be built from today's figures; null when one can, or one was just saved. */
  refused: string[] | null
  /** One sent after it that may wait there instead: no answer says whether it was saved. */
  unclear: Attempt | null
  /** The newest attempt when it was not saved, unless `failed` says so. */
  notSaved: Attempt | null
  /** What the last send of the visit answered when it was not saved, or that no answer came. */
  failed: Extract<SendOutcome, { kind: 'refused' | 'lost' }> | null
  /** Sending is the next step, and not signing or nothing at all. */
  sendIsNext: boolean
}

/**
 * The year on the page. What the last send answered stands until the server
 * lists an attempt from after it (a row may be late or never written): the
 * underlag that was saved, or that no answer came. An attempt that was not
 * saved, or may not have been, is said until the year's return has reached
 * Skatteverket after it.
 */
export function filingView({ stored, upload }: Pick<Overview, 'stored' | 'upload'>, sent: Sent | null): FilingView {
  const status = stored?.current ? STATUS_KEYS[stored.current.status] : undefined
  const received = status === 'status_final_tax' ? 'final_tax' : stored?.filed ? 'filed' : null

  const { latest, latestUnclear } = upload
  const unlisted = sent && !isAfter(latest, sent.before) ? sent.outcome : null
  const justSaved = unlisted?.kind === 'saved' ? attemptOf(unlisted) : null
  const saved = justSaved ?? upload.latestSaved
  const stale = justSaved ? false : upload.stale
  const refused = justSaved ? null : upload.refused
  const failed = sent?.outcome.kind === 'refused' ? sent.outcome : unlisted?.kind === 'lost' ? unlisted : null

  return {
    received,
    notFiled: status === 'status_sent_out' && received === null,
    filingMayNotShow: stored !== null && (received === null || (received === 'filed' && saved?.state === 'waiting')),
    saved,
    stale,
    refused,
    // One just saved took its place, and one just lost says the same.
    unclear: !justSaved && failed?.kind !== 'lost' && latestUnclear?.state !== 'filed' ? latestUnclear : null,
    notSaved: !justSaved && !failed && latest && isFailure(latest) && latest.state !== 'filed' ? latest : null,
    failed,
    sendIsNext: saved ? stale === true : received === null,
  }
}

/** Skatteverket answered that nothing was saved. */
function isFailure({ outcome, unclear }: Attempt): boolean {
  return outcome !== 'saved' && !unclear
}

function isAfter(attempt: Attempt | null, before: Attempt | null): boolean {
  return attempt !== null && (before === null || Date.parse(attempt.createdAt) > Date.parse(before.createdAt))
}

function attemptOf({ signingUrl, savedAt }: Extract<SendOutcome, { kind: 'saved' }>): Attempt {
  return { outcome: 'saved', unclear: false, createdAt: savedAt, signingUrl, errors: null, opensOn: null, state: 'waiting' }
}

/** Answers that mean: connect to Skatteverket with BankID before the call can succeed. */
const CONNECT_CODES = new Set([
  'NOT_CONNECTED',
  'SESSION_EXPIRED',
  'REFRESH_EXHAUSTED',
  'TOKEN_REVOKED',
  'TOKEN_CORRUPTED',
  'MISSING_SCOPE',
])

/** Whether logging in with BankID again is the way out of a refusal. */
export function needsBankId({ code, connect }: Refusal): boolean {
  return connect === true || CONNECT_CODES.has(code ?? '')
}

/** What went wrong with a call, as the panel says it. */
export interface Failure {
  message: string
  connect: boolean
  errors: string[]
}

export function failureFrom(refusal: Refusal, options: { locale: ErrorLocale; fallback: string }): Failure {
  // Listed under the message: left in, the findings would be read as a form's field errors.
  const { errors, connect: _connect, ...answer } = refusal
  return {
    message: getErrorMessage(answer, options),
    connect: needsBankId(refusal),
    errors: errors ?? [],
  }
}
