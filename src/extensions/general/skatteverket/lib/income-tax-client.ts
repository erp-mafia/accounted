import { z } from 'zod'
import { isIsoDateShaped } from '@/lib/invariants'
import { createLogger } from '@/lib/logger'
import { getRelease } from '@/lib/observability/sink'
import { INCOME_TAX_SCOPE, incomeTaxApiBaseUrl } from '@/lib/skatteverket/income-tax-api'
import { SkatteverketAuthError, skvRequestWithAuth, type SkvAuth } from './api-client'
import type { SkvAuditActor } from './audit'
import { getStoredScope } from './token-store'

/**
 * Skatteverket's Inkomstdeklaration 2-4 API, v1 (RAML 1.0.3; Tjänstebeskrivning
 * Inkomstdeklaration 2-4 via API, dokumentversion 1.04, 2026-10-01, below "TB"):
 *
 *   POST /{idPers}/perioder/{raTom}/deklarationsunderlag   Lämna (TB 4.1)
 *   GET  /{idPers}/perioder                                 Hämta status (TB 4.3)
 *
 * Nothing here files a declaration. An upload puts the underlag in the
 * company's eget utrymme, where "Underlaget anses aldrig inkommet till
 * Skatteverket så länge det ligger i det egna utrymmet" (TB 1.3): a behörig
 * företrädare signs it on Mina sidor, through the deep link the upload
 * answers. Uploading needs no role at Skatteverket ("Det behövs ingen
 * ombudsbehörighet för att lämna in deklarationsuppgifter till eget utrymme",
 * TB 2.3), so an upload is never proof that the person may represent the
 * company: its audit label must never join PROOF_ENDPOINTS
 * (connection-store.ts). Reading the status needs one: "ensam firmatecknare,
 * VD, deklarationsombud eller läsombud" (Utvecklarportalen, Inkomstdeklaration
 * 2-4, Översikt).
 *
 * Both calls run on a person's own BankID token (scope inkforetag). The base
 * URL is SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL, which has no default:
 * callers check incomeTaxApiAvailable (lib/skatteverket/income-tax-api.ts)
 * first, and a call without it is a bug.
 *
 * 401, 403 and 429 are thrown by the transport as SkatteverketAuthError; every
 * other answer is read here into a typed outcome whose Swedish sentence says
 * what Skatteverket's answer means and whether anything was saved, as the
 * terms require (Allmänna villkor Inkomstdeklaration 2-4 v1.0, avsnitt 8).
 */

const log = createLogger('skatteverket-income-tax')

/**
 * The audit labels (skatteverket_api_audit_log.endpoint). The reset guards and
 * the ownership proof read other labels only; never relabel these.
 */
export const INCOME_TAX_AUDIT_ENDPOINTS = {
  upload: 'income-tax/upload',
  status: 'income-tax/status',
} as const

/**
 * "Maximal svarstid för driftsatt tjänst ... 30 sekunder" and 45 seconds for
 * the komplett testtjänst, after which Skatteverket answers an error itself
 * (TB 3.3). Waiting a little longer lets that answer arrive instead of our
 * own timeout.
 */
const PRODUCTION_TIMEOUT_MS = 35_000
const TEST_TIMEOUT_MS = 50_000

/** The test service's host (TB 5.1). */
const TEST_HOST = 'api.test.skatteverket.se'

/** "Format OrgNr: 16NNNNNNNNNN" (TB 4.1), the only identity this API files under. */
const ID_PERS = /^16\d{10}$/

/** Whether a 12-digit redovisare is a legal person's, the identity the API takes. */
export function isIncomeTaxIdentity(redovisare: string): boolean {
  return ID_PERS.test(redovisare)
}

/** One räkenskapsår in Skatteverket's status list (TB 4.3, Statuslista). */
export interface IncomeTaxStatusRow {
  /** The räkenskapsår's last day, YYYY-MM-DD. */
  raTom: string
  /** INK2, INK3 or INK4; kept as written should Skatteverket add a type. */
  deklarationstyp: string
  /**
   * Deklaration utskickad, Deklaration inlämnad or Slutlig skatt fastställd;
   * kept as written should Skatteverket add one.
   */
  status: string
  /** "Fältet kan vara tomt": null when empty or absent. */
  statusDatum: string | null
}

/** Who files: the company itself, as INFO.SRU names it (TB 4.1, filframställare). */
export interface IncomeTaxFilframstallare {
  /** 16NNNNNNNNNN, sent as the JSON integer the RAML schema types it as. */
  orgnr: string
  /** "Organisationens registrerade namn" */
  namn: string
  /** "För och efternamn på den som lämnar in deklarationen" */
  kontaktperson: string
  /** "E-post till den som lämnat in deklarationen" */
  epost: string
  /** Optional, at most 15 characters. */
  telefon?: string | null
}

export interface IncomeTaxUploadInput {
  /** The company the declaration is for, 16NNNNNNNNNN. */
  idPers: string
  /** "den sista dagen för det aktuella räkenskapsåret", YYYY-MM-DD (TB 4.1). */
  raTom: string
  filframstallare: IncomeTaxFilframstallare
  /** The zipped reports folder, base64 (Utvecklarportalen, Exempel). */
  deklarationspaket: string
}

/** What the upload led to. Each failure says whether anything was saved and why. */
export type IncomeTaxUploadOutcome =
  | {
      kind: 'saved'
      /** Skatteverket's id for the received underlag. */
      mottaget: string | null
      /** The deep link to "Granska och skicka in" on Mina sidor; null when the answer held no https link. */
      signingUrl: string | null
    }
  | {
      /** Skatteverket's validation refused the underlag; nothing was saved. */
      kind: 'refused'
      httpStatus: number
      messageSv: string
      /** Skatteverket's own findings, one sentence each. */
      errors: string[]
    }
  | {
      /** Skatteverket found no räkenskapsår ending on raTom for the company; nothing was saved. */
      kind: 'not_found'
      httpStatus: 404
      messageSv: string
    }
  | {
      /** The period is not open for filing yet; nothing was saved. */
      kind: 'not_open'
      httpStatus: 503
      messageSv: string
      /** The day Skatteverket opens the period, YYYY-MM-DD, when it said. */
      opensOn: string | null
    }
  | {
      /** Skatteverket refused the request itself: a fault in how Accounted sent it. */
      kind: 'request_refused'
      httpStatus: number
      messageSv: string
    }
  | {
      /** Skatteverket's service failed; whether the underlag was saved is unknown. */
      kind: 'skv_failing'
      httpStatus: number
      messageSv: string
    }

export type IncomeTaxStatusOutcome =
  | { ok: true; statuses: IncomeTaxStatusRow[] }
  | { ok: false; kind: 'request_refused' | 'skv_failing'; httpStatus: number; messageSv: string }

/** The 403 a status read gets from a person without a role for the company. */
export const INCOME_TAX_STATUS_ROLE_MISSING_SV =
  'Skatteverket visar inte inkomstdeklarationens status för den som är ansluten. Status visas bara för den som ' +
  'är ensam firmatecknare, vd, deklarationsombud eller läsombud för företaget hos Skatteverket.'

/** The 403 an upload gets: no role is needed to upload, so it is never the person's. */
export const INCOME_TAX_UPLOAD_FORBIDDEN_SV =
  'Skatteverket nekade Accounted att lämna underlaget (403), så inget är sparat hos Skatteverket. Att lämna ett ' +
  'underlag kräver ingen behörighet hos Skatteverket, så felet ligger hos Accounted: kontakta support.'

/** A stored token that Skatteverket granted without the API's scope. */
export const INCOME_TAX_SCOPE_MISSING_SV =
  'Anslutningen till Skatteverket omfattar inte Inkomstdeklaration 2-4, så inget har skickats. Anslut igen med ' +
  'BankID under Inställningar → Kopplingar → Skatteverket. Saknas tjänsten även efter det har Skatteverket inte ' +
  'öppnat den för Accounted ännu: kontakta support.'

const UPLOAD_INPUT = z.object({
  idPers: z.string().regex(ID_PERS),
  raTom: z.iso.date(),
  // Limits from the RAML schema deklarationsunderlaginlamning_request.json
  // and TB 4.1.
  filframstallare: z.object({
    orgnr: z.string().regex(ID_PERS),
    namn: z.string().min(1).max(250),
    kontaktperson: z.string().min(1).max(250),
    epost: z.string().min(4).max(250).email(),
    telefon: z.string().min(1).max(15).nullish(),
  }),
  deklarationspaket: z.string().min(1).regex(/^[A-Za-z0-9+/]+={0,2}$/),
})

/** The base URL, or a thrown bug: every caller checks incomeTaxApiAvailable first. */
function baseUrl(): string {
  const url = incomeTaxApiBaseUrl()
  if (!url) throw new Error('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL is not set: the income tax API is off')
  return url
}

function timeoutFor(url: string): number {
  try {
    return new URL(url).host === TEST_HOST ? TEST_TIMEOUT_MS : PRODUCTION_TIMEOUT_MS
  } catch {
    // A base URL that is no URL: the transport refuses it with its own
    // message (requireHttpsUrl) before anything is sent.
    return PRODUCTION_TIMEOUT_MS
  }
}

/** external_client_software: "Namn eller ID på programvara och version" (TB 5.6). */
function clientSoftware(): string {
  const release = getRelease()
  return `Accounted/${release ? release.slice(0, 12) : 'dev'}`
}

/**
 * Refuses, before any call, a person's token that Skatteverket granted without
 * inkforetag: the call would only be refused. Unknown scope (no row, nothing
 * recorded) lets the call decide. ACCESS_DENIED, not MISSING_SCOPE: a cron
 * flags a MISSING_SCOPE row for a new consent, and the same token still files
 * moms and reads the skattekonto.
 */
async function requireIncomeTaxScope(auth: SkvAuth): Promise<void> {
  if (auth.mode !== 'user') return
  const scope = await getStoredScope(auth.userId, auth.companyId)
  if (scope === null) return
  if (scope.split(/\s+/).includes(INCOME_TAX_SCOPE)) return
  throw new SkatteverketAuthError(INCOME_TAX_SCOPE_MISSING_SV, 'ACCESS_DENIED')
}

/**
 * Lämna: put the underlag in the company's eget utrymme. A later upload for
 * the same räkenskapsår replaces it: "det alltid är det senaste
 * deklarationsunderlaget som visas" (TB 2.3), so a retry is safe.
 *
 * The body holds exactly the schema's keys ("additionalProperties": false),
 * with filframstallareOrgnr as the integer the RAML schema types it as (TB 4.1
 * says String; the RAML is the technical description to build from:
 * "utgå från den tekniska beskrivningen i RAML-filen", Utvecklarportalen,
 * Driftsatt tjänst steg 5, and its own example sends 165500000000).
 */
export async function uploadIncomeTaxUnderlag(
  auth: Extract<SkvAuth, { mode: 'user' }>,
  input: IncomeTaxUploadInput,
  actor: SkvAuditActor,
): Promise<IncomeTaxUploadOutcome> {
  const parsed = UPLOAD_INPUT.safeParse(input)
  if (!parsed.success) {
    // The caller builds this from the company and the person: a gap is a bug
    // in the caller, never something to send for Skatteverket to refuse.
    throw new Error(`income tax upload input does not fit the API: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`)
  }
  await requireIncomeTaxScope(auth)

  const url = baseUrl()
  const { filframstallare } = input
  const body = {
    filframstallareOrgnr: Number(filframstallare.orgnr),
    filframstallareNamn: filframstallare.namn,
    filframstallareKontaktperson: filframstallare.kontaktperson,
    filframstallareEpost: filframstallare.epost,
    ...(filframstallare.telefon ? { filframstallareTelefon: filframstallare.telefon } : {}),
    deklarationspaket: input.deklarationspaket,
  }

  let response: Response
  try {
    response = await skvRequestWithAuth(
      auth,
      'POST',
      `/${input.idPers}/perioder/${input.raTom}/deklarationsunderlag`,
      { endpoint: INCOME_TAX_AUDIT_ENDPOINTS.upload, agRegistreradId: input.idPers, expectJson: true, ...actor },
      body,
      { baseUrl: url, accept: 'application/json', timeoutMs: timeoutFor(url), clientSoftware: clientSoftware() },
    )
  } catch (err) {
    if (err instanceof SkatteverketAuthError && err.detail === 'FORBIDDEN_UNEXPLAINED') {
      const forbidden = new SkatteverketAuthError(INCOME_TAX_UPLOAD_FORBIDDEN_SV, 'ACCESS_DENIED')
      forbidden.tokenRow = err.tokenRow
      throw forbidden
    }
    throw err
  }

  if (response.ok) {
    const answer = (await response.json().catch(() => null)) as { mottaget?: unknown; url?: unknown } | null
    return {
      kind: 'saved',
      mottaget: typeof answer?.mottaget === 'string' && answer.mottaget.trim() !== '' ? answer.mottaget.trim() : null,
      signingUrl: signingUrlOf(answer?.url),
    }
  }
  return readUploadRefusal(response, input.raTom)
}

/**
 * The deep link, trimmed (Skatteverket's own example answers it with spaces
 * around it) and only when it is an https address: it is rendered as a link.
 */
export function signingUrlOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const url = raw.trim()
  if (!url.startsWith('https://')) return null
  try {
    new URL(url)
  } catch {
    // Not a URL at all: no link is shown, and the page tells the person to
    // sign on Mina sidor instead.
    return null
  }
  return url
}

/** "Försök igen [YYYY-MM-DD]", or the Retry-After date (TB 5.6, 5.7). */
function opensOnOf(response: Response, text: string): string | null {
  const fromHeader = response.headers.get('Retry-After')?.match(/\d{4}-\d{2}-\d{2}/)?.[0]
  if (fromHeader) return fromHeader
  return text.match(/F[öo]rs[öo]k igen\s+(\d{4}-\d{2}-\d{2})/i)?.[1] ?? null
}

/**
 * Skatteverket's validation findings, one sentence each, in either documented
 * shape: { errors: [{ id, detail }] } (TB 5.7) or { errors: ["<folder>/reports/
 * ink2.xbrl: <sentence>"] } (Utvecklarportalen, Exempel). The file path in
 * front of a sentence names our own package, so it is left out.
 */
export function validationErrorsOf(body: unknown): string[] | null {
  const errors = (body as { errors?: unknown } | null)?.errors
  if (!Array.isArray(errors)) return null
  const sentences = errors.flatMap((entry): string[] => {
    if (typeof entry === 'string') return [entry.replace(/^[^\s:]*\.xbrl:\s*/i, '').trim()]
    const detail = (entry as { detail?: unknown } | null)?.detail
    return typeof detail === 'string' ? [detail.trim()] : []
  })
  return sentences.filter((sentence) => sentence !== '')
}

async function readUploadRefusal(response: Response, raTom: string): Promise<IncomeTaxUploadOutcome> {
  const status = response.status
  const text = await response.text().catch(() => '')
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    // Not JSON: a 503 answers plain text (RAML http503.txt); read as text below.
    body = null
  }

  if (status === 400) {
    const errors = validationErrorsOf(body)
    if (errors && errors.length > 0) {
      return {
        kind: 'refused',
        httpStatus: status,
        errors,
        messageSv:
          'Skatteverket tog inte emot underlaget, så inget är sparat hos Skatteverket. Skatteverkets kontroll ' +
          'svarade med felen nedan: rätta dem i bokföringen eller deklarationen och skicka igen.',
      }
    }
  }

  if (status === 404) {
    return {
      kind: 'not_found',
      httpStatus: 404,
      messageSv:
        `Skatteverket hittade inget räkenskapsår för företaget som slutar ${raTom} (404), så inget är sparat hos ` +
        'Skatteverket. Kontrollera att räkenskapsårets sista dag i Accounted är densamma som hos Skatteverket.',
    }
  }

  if (status === 503 && /har inte öppnat för inlämning/i.test(text)) {
    const opensOn = opensOnOf(response, text)
    return {
      kind: 'not_open',
      httpStatus: 503,
      opensOn,
      messageSv:
        'Skatteverket tar inte emot inkomstdeklarationer för perioden ännu, så inget är sparat hos Skatteverket.' +
        (opensOn ? ` Skatteverket tar emot från ${opensOn}.` : ''),
    }
  }

  if (status >= 500) {
    return {
      kind: 'skv_failing',
      httpStatus: status,
      messageSv:
        `Skatteverkets tjänst svarade med ett fel (${status}), så det är oklart om underlaget hann sparas. ` +
        'Skicka igen om en minut: ett nytt underlag ersätter det förra hos Skatteverket.',
    }
  }

  // 400 without findings ("Bad request", "No map named 'reports' found"),
  // 405, 406, 409, 415, 422: the request or the package was wrong, which is
  // ours to fix. The body goes to the log for that.
  log.error('Skatteverket refused the income tax upload request itself', {
    status,
    body: text.slice(0, 300),
  })
  return {
    kind: 'request_refused',
    httpStatus: status,
    messageSv:
      `Skatteverket tog inte emot anropet (${status}), så inget är sparat hos Skatteverket. Felet ligger i hur ` +
      'Accounted skickade underlaget, inte i deklarationen: kontakta support.',
  }
}

/**
 * Hämta status: every räkenskapsår Skatteverket lists for the company, "200 och
 * tom lista" when it has none (TB 4.3). Read leniently: statusDatum is missing
 * from the RAML 1.0.3 schema and "Fältet kan vara tomt" in TB 4.3, and an entry
 * without a readable raTom or status is skipped.
 *
 * A 403 here means the person has no role for the company (see the module
 * comment), and is thrown as BEHORIGHET_SAKNAS with the roles named.
 */
export async function getIncomeTaxStatuses(
  auth: SkvAuth,
  idPers: string,
  actor: SkvAuditActor,
): Promise<IncomeTaxStatusOutcome> {
  if (!ID_PERS.test(idPers)) throw new Error('income tax status read needs a 16NNNNNNNNNN identity')
  await requireIncomeTaxScope(auth)

  const url = baseUrl()
  let response: Response
  try {
    response = await skvRequestWithAuth(
      auth,
      'GET',
      `/${idPers}/perioder`,
      { endpoint: INCOME_TAX_AUDIT_ENDPOINTS.status, agRegistreradId: idPers, expectJson: true, ...actor },
      undefined,
      { baseUrl: url, accept: 'application/json', timeoutMs: timeoutFor(url) },
    )
  } catch (err) {
    if (err instanceof SkatteverketAuthError && err.detail === 'FORBIDDEN_UNEXPLAINED') {
      const noRole = new SkatteverketAuthError(INCOME_TAX_STATUS_ROLE_MISSING_SV, 'BEHORIGHET_SAKNAS')
      noRole.tokenRow = err.tokenRow
      throw noRole
    }
    throw err
  }

  if (response.ok) {
    const body = await response.json().catch(() => null)
    if (!Array.isArray(body)) {
      log.error('Skatteverket answered the income tax status read with something other than a list', {
        status: response.status,
      })
      return {
        ok: false,
        kind: 'skv_failing',
        httpStatus: 502,
        messageSv: 'Skatteverkets svar om deklarationens status gick inte att läsa. Försök igen om en stund.',
      }
    }
    return { ok: true, statuses: body.flatMap(statusRowOf) }
  }

  const status = response.status
  if (status >= 500) {
    return {
      ok: false,
      kind: 'skv_failing',
      httpStatus: status,
      messageSv: `Skatteverkets tjänst svarade med ett fel (${status}). Försök igen om en minut.`,
    }
  }
  log.error('Skatteverket refused the income tax status request itself', {
    status,
    body: (await response.text().catch(() => '')).slice(0, 300),
  })
  return {
    ok: false,
    kind: 'request_refused',
    httpStatus: status,
    messageSv: `Skatteverket tog inte emot frågan om deklarationens status (${status}). Felet ligger hos Accounted: kontakta support.`,
  }
}

function statusRowOf(entry: unknown): IncomeTaxStatusRow[] {
  if (entry === null || typeof entry !== 'object') return []
  const { raTom, deklarationstyp, status, statusDatum } = entry as Record<string, unknown>
  if (typeof raTom !== 'string' || !isIsoDateShaped(raTom)) return []
  if (typeof status !== 'string' || status.trim() === '') return []
  return [
    {
      raTom,
      deklarationstyp: typeof deklarationstyp === 'string' ? deklarationstyp : '',
      status: status.trim(),
      statusDatum: typeof statusDatum === 'string' && isIsoDateShaped(statusDatum) ? statusDatum : null,
    },
  ]
}

/** The row Skatteverket lists for the räkenskapsår ending on raTom, if any. */
export function statusForYear(statuses: readonly IncomeTaxStatusRow[], raTom: string): IncomeTaxStatusRow | null {
  return statuses.find((row) => row.raTom === raTom) ?? null
}
