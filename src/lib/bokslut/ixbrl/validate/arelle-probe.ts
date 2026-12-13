/**
 * Is the Arelle validator able to give a verdict right now?
 *
 * Connected filing runs every document through the validator
 * (./arelle-client.ts) and stops with BOLAGSVERKET_ARELLE_UNAVAILABLE when no
 * verdict comes back. So a validator that is down, or one that refuses this
 * application's token, blocks every company's filing, and the first to know
 * used to be a customer. The alarm job
 * (/api/extensions/bolagsverket/arelle-validator/cron) asks this every
 * quarter hour and fails its run when the answer is no, which the cron watch
 * (lib/cron/watch.ts) mails to the team.
 *
 * The question is the validator's own instance check, `GET <url>?deep=1`
 * with the token (services/arelle-validator/README.md): the instance validates
 * its built-in samples and answers 200, with the NOT-A-VERDICT marker, only
 * when each good sample passes and each broken one fails. Asking with the token
 * is what catches a token that differs between the application and the
 * validator, which `?health=1` (no token) cannot see. What a passing check is
 * stays the validator's rule; this reads its answer.
 *
 * The answer also names the rule the validator runs (`service N` in its
 * validator_version). The validator is deployed by hand, apart from this
 * application, so after a change to the rule an instance check can pass on a
 * validator that still runs the older one. That raises the alarm too, as
 * `outdated`, until the validator is deployed. It stops no filing: filing goes
 * on, under the older rule.
 */

/**
 * The rule this application expects the validator to run: SERVICE_VERSION in
 * services/arelle-validator/arelle_validator/__init__.py, which is raised with
 * every change to the rule (a test holds the two together). A validator that
 * runs a newer rule passes.
 */
export const VALIDATOR_SERVICE_VERSION = 2

/**
 * The check validates the validator's thirteen built-in samples one after
 * another (four are refused before Arelle runs), each Arelle run stopped at
 * 50 s, in a function the host stops at 300 s. A check that has not answered
 * in 240 s is stuck or far slower than usual, and the alarm job (maxDuration
 * 300) still has time to record it.
 */
export const ARELLE_PROBE_TIMEOUT_MS = 240_000

const NOT_A_VERDICT = 'NOT-A-VERDICT'
const DETAIL_MAX = 200
const CONSEQUENCE = 'Every Bolagsverket filing stops with BOLAGSVERKET_ARELLE_UNAVAILABLE until it is fixed.'

export type ArelleProbeProblem =
  /** The application has no token: the validator refuses every validation without one. */
  | 'token_missing'
  /** The validator answered 401: the two projects hold different tokens. */
  | 'token_mismatch'
  /** No answer at all: the network, the host or the time limit. */
  | 'unreachable'
  /** A 5xx: the instance is incomplete, a sample came out wrong, or it failed. */
  | 'unavailable'
  /** Any other answer: a wrong address, a redirect, or something else answering. */
  | 'unexpected_answer'
  /** The instance check passes, but on an older rule than VALIDATOR_SERVICE_VERSION: filing goes on, under that rule. */
  | 'outdated'

export type ArelleProbeResult =
  | { ok: true; httpStatus: number; samples: Record<string, string>; seconds: number | null }
  | { ok: false; problem: ArelleProbeProblem; httpStatus: number | null; message: string }

/**
 * Thrown by the alarm job so its run fails: the message lands in the run
 * ledger and from there in the cron watch's mail, and the code is the one a
 * filing gets for the same outage. An outdated validator is no outage: it has
 * a name and a code of its own, and its message says that filing goes on.
 */
export class ArelleValidatorDownError extends Error {
  readonly code: 'BOLAGSVERKET_ARELLE_UNAVAILABLE' | 'BOLAGSVERKET_ARELLE_OUTDATED'
  readonly problem: ArelleProbeProblem
  readonly httpStatus: number | null

  constructor(result: Extract<ArelleProbeResult, { ok: false }>) {
    super(result.message)
    const outdated = result.problem === 'outdated'
    this.name = outdated ? 'ArelleValidatorOutdated' : 'ArelleValidatorDown'
    this.code = outdated ? 'BOLAGSVERKET_ARELLE_OUTDATED' : 'BOLAGSVERKET_ARELLE_UNAVAILABLE'
    this.problem = result.problem
    this.httpStatus = result.httpStatus
  }
}

function clip(text: string): string {
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX)}...` : text
}

function down(problem: ArelleProbeProblem, httpStatus: number | null, what: string, consequence = CONSEQUENCE): ArelleProbeResult {
  return { ok: false, problem, httpStatus, message: `${what} ${consequence}` }
}

/** The N of `service N` in a validator_version such as "arelle 2.48.0; service 2". */
function serviceVersion(validatorVersion: unknown): number | null {
  if (typeof validatorVersion !== 'string') return null
  const match = /(?:^|; )service (\d+)(?:;|$)/.exec(validatorVersion)
  return match ? Number(match[1]) : null
}

/** What a refusal's body says, in the validator's own codes: never a document, only codes and counts. */
function bodyDetail(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null
  const fields = body as Record<string, unknown>
  if (typeof fields.error === 'string' && fields.error) return clip(fields.error)
  if (Array.isArray(fields.missing) && fields.missing.length > 0) return clip(`missing ${fields.missing.map(String).join(', ')}`)
  if (typeof fields.samples === 'object' && fields.samples !== null) {
    const samples = Object.entries(fields.samples as Record<string, unknown>).map(([name, verdict]) => `${name}=${String(verdict)}`)
    if (samples.length > 0) return clip(`samples ${samples.join(', ')}`)
  }
  return null
}

function unreachableReason(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && error.name === 'TimeoutError') return `no answer in ${Math.round(timeoutMs / 1000)} s`
  if (!(error instanceof Error)) return 'the request failed'
  // Node's fetch says only "fetch failed"; the cause names what (ENOTFOUND, ECONNREFUSED).
  const cause = (error as { cause?: { code?: unknown } }).cause
  const code = typeof cause?.code === 'string' ? ` (${cause.code})` : ''
  return clip(`${error.message}${code}`)
}

function isInstanceCheckPass(
  body: unknown,
): body is { samples: Record<string, string>; seconds?: unknown; validator_version?: unknown } {
  if (typeof body !== 'object' || body === null) return false
  const fields = body as Record<string, unknown>
  return (
    fields.status === 'ok' &&
    // The samples say it was the instance check that answered, not ?health=1.
    typeof fields.samples === 'object' &&
    fields.samples !== null &&
    Array.isArray(fields.issues) &&
    fields.issues.some((issue) => typeof issue === 'object' && issue !== null && (issue as { code?: unknown }).code === NOT_A_VERDICT)
  )
}

export async function probeArelleValidator(options: {
  url: string
  token?: string
  timeoutMs?: number
}): Promise<ArelleProbeResult> {
  const timeoutMs = options.timeoutMs ?? ARELLE_PROBE_TIMEOUT_MS
  if (!options.token) {
    return down(
      'token_missing',
      null,
      'Arelle validator token missing: BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN is not set, and the validator refuses every validation without it.',
    )
  }

  let target: URL
  try {
    target = new URL(options.url)
  } catch {
    // Not swallowed: the failure is the result, and the alarm job fails its run with it.
    return down('unexpected_answer', null, 'Arelle validator address unreadable: BOLAGSVERKET_ARELLE_VALIDATOR_URL is not a URL.')
  }
  target.searchParams.set('deep', '1')

  let response: Response
  try {
    response = await fetch(target, {
      method: 'GET',
      headers: { Authorization: `Bearer ${options.token}` },
      // A redirect in front of the validator breaks filing (the application's
      // POST arrives as a GET), and a followed one drops the token and reads
      // as a 401. So a redirect is reported as what it is.
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return down('unreachable', null, `Arelle validator unreachable: ${unreachableReason(error, timeoutMs)}.`)
  }

  const status = response.status
  // The deep check sends its headers before the body: a body that stalls or
  // breaks is a transport failure (or the timeout), not a strange answer.
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    return down('unreachable', status, `Arelle validator unreachable: ${unreachableReason(error, timeoutMs)} while reading its answer.`)
  }
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    // Not swallowed: a gateway's HTML error page is no JSON, and the status
    // below still says what happened.
    body = null
  }

  if (status === 200 && isInstanceCheckPass(body)) {
    const service = serviceVersion(body.validator_version)
    if (service === null || service < VALIDATOR_SERVICE_VERSION) {
      return down(
        'outdated',
        status,
        `Arelle validator runs an older rule: its instance check passes, on ${service === null ? 'a validator that names no rule' : `service ${service}`}, and this application expects service ${VALIDATOR_SERVICE_VERSION}. Deploy the validator from a clean checkout of main (services/arelle-validator/README.md, Deploy).`,
        'Filing goes on meanwhile, under the older rule.',
      )
    }
    return { ok: true, httpStatus: status, samples: body.samples, seconds: typeof body.seconds === 'number' ? body.seconds : null }
  }
  if (status === 401) {
    return down(
      'token_mismatch',
      status,
      'Arelle validator token mismatch: the instance check answered HTTP 401, so BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN here differs from ARELLE_VALIDATOR_TOKEN on the validator.',
    )
  }
  const detail = bodyDetail(body)
  if (status >= 500) {
    return down('unavailable', status, `Arelle validator unavailable: the instance check answered HTTP ${status}${detail ? ` (${detail})` : ''}.`)
  }
  const what =
    status >= 300 && status < 400
      ? 'a redirect; point BOLAGSVERKET_ARELLE_VALIDATOR_URL at the final address'
      : status === 200
        ? 'a 200 that is not the instance check'
        : detail
  return down('unexpected_answer', status, `Arelle validator gave an unexpected answer: the instance check answered HTTP ${status}${what ? ` (${what})` : ''}.`)
}
