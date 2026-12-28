/**
 * Shared AGI "skicka för signering" chain: POST /underlag -> poll
 * kontrollresultat -> skapaGranskningsunderlag(lasPeriod) -> the Mina Sidor
 * signing link. The AGI twin of vat-submit.ts.
 *
 * The chain is two steps, exported on their own so every door runs the same
 * code and flips the same rows:
 *   - submitAgiUnderlag: regenerate an unfiled underlag from current data,
 *     POST /underlag, poll kontrollresultat;
 *   - createAgiSigningLink: skapaGranskningsunderlag with the period locked.
 * Callers:
 *   - `POST /agi/send-for-signing` (index.ts), the panel's one-click
 *     "Skicka för signering": submitAgiChain;
 *   - the pending-operations commit service `commitSubmitAgi` (index.ts),
 *     behind MCP gnubok_agi_submit: submitAgiChain;
 *   - `POST /agi/submit` and `POST /agi/granskningsunderlag`, the panel's
 *     advanced recovery buttons: one step each.
 * The panel used to run the chain itself across three routes that flipped
 * agi_declarations by period only, so a correction run sharing the period
 * was flipped with it. Here every status flip is scoped by the salary run,
 * with the monotonic guards the commit service already had.
 *
 * Nothing here files the AGI: filing is the user's BankID signature in Mina
 * Sidor after the lock. The kvittens is recorded later, through the
 * compare-and-set promotion in agi-kvittens-reconcile.ts.
 *
 * Uploads to a period that is not signed add up in Eget utrymme, so before a
 * new underlag the earlier inlämning Accounted read in for the period is
 * taken out again (removeSupersededInlamning, "Ta bort sparad inlämning").
 * One send at a time does that for a period, and an upload that got no answer
 * is remembered (agi-upload-claim.ts).
 *
 * SkatteverketAuthError propagates to the caller: the route maps it through
 * handleSkvError, the commit service through mapServiceError. Every SKV call
 * writes its own audit row in the transport ('agi/submit' with outcome 'ok'
 * is read by the migration-reset guard; never relabel it).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExtensionContext } from '@/lib/extensions/types'
import { sleep } from '@/lib/utils'
import { agiGetKontrollresultat, agiPostUnderlag, agiSkapaGranskningsunderlag, agiTaBortSparadInlamning } from './agi-client'
import { firstAgiKontrollMessage, summarizeAgiKontrollrapport, type AgiKontrollrapportSummary } from './agi-kontrollrapport'
import { agiInlamningKey, parseTrackedAgiInlamning } from './agi-submission-status'
import { claimAgiUpload } from './agi-upload-claim'
import { SkatteverketAuthError } from './api-client'
import { buildAgiUnderlag, refreshAgiUnderlag } from './declaration-prep'

export interface AgiSubmitChainOptions {
  /** Kontrollresultat polls after the first read (Skatteverket is usually sub-second). */
  extraPolls?: number
  pollIntervalMs?: number
}

/** Why a step stopped. `recoverable`: nothing is wrong with the declaration, try again shortly. */
export interface AgiStepFailure {
  ok: false
  code: string
  httpStatus: number
  recoverable: boolean
  error: string
  details?: Record<string, unknown>
  /** Skatteverket's own felkod on a refused call, for the route's log line. */
  skvKod?: number
}

/** The run's declaration as Skatteverket addresses it. */
export interface AgiRunTarget {
  salaryRunId: string
  arbetsgivare: string
  period: string
  periodYear: number
  periodMonth: number
}

export type AgiUnderlagStepResult =
  | {
      ok: true
      target: AgiRunTarget
      inlamningId: number
      /** Skatteverket's kontrollsvar on an accepted underlag (warnings), masked; null when it sent none. */
      kontrollrapport: AgiKontrollrapportSummary | null
      /**
       * true when refreshAgiUnderlag replaced the stored XML before the POST:
       * the figures posted differ from the underlag last generated or
       * downloaded, and every door says so.
       */
      underlagRegenerated: boolean
    }
  | AgiStepFailure

export type AgiSigningLinkStepResult =
  | { ok: true; signingUrl: string; tillstand: string }
  | AgiStepFailure

export type AgiSubmitChainResult =
  | {
      ok: true
      signingUrl: string
      arbetsgivare: string
      period: string
      inlamningId: number
      tillstand: string
      /** As on the underlag step: the stored XML was replaced before the POST. */
      underlagRegenerated: boolean
    }
  | AgiStepFailure

/** Flip the run's own declaration, only out of the given statuses. */
function flipRunDeclaration(supabase: SupabaseClient, companyId: string, target: AgiRunTarget, status: string, from: string[]) {
  // Every status flip names the run: a correction run sharing the period
  // keeps its own (still valid) declaration.
  return supabase
    .from('agi_declarations')
    .update({ status })
    .eq('company_id', companyId)
    .eq('salary_run_id', target.salaryRunId)
    .eq('period_year', target.periodYear)
    .eq('period_month', target.periodMonth)
    .in('status', from)
}

/** Skatteverket's own service failing: the call can be made again later. */
const SKV_SERVICE_DOWN = new Set([502, 503, 504])

/**
 * Take the period's earlier inlämning, the one Accounted read into Eget
 * utrymme and has not seen signed (agiInlamningKey), out again before a new
 * underlag goes in. Uploads to a period that is not signed add up: "Du kan
 * välja att ladda upp flera filer med de uppgifter som ska ingå i
 * arbetsgivardeklarationen ... Du behöver inte ladda upp filerna vid samma
 * tillfälle" (Teknisk beskrivning 1.1.18.2, 4.2.1), and an individuppgift
 * only replaces one with the same identity (8.1.3). A person the new
 * underlag leaves out would otherwise still be in the draft that is signed.
 *
 * "Ta bort sparad inlämning" reaches the unsigned draft only. Nothing left
 * to remove (refused at kontroll, removed in the e-tjänst ("Du kan också
 * ändra, eller ta bort, uppgifter som du tidigare har sparat i e-tjänsten",
 * 4.2.2), signed) goes on as removed. Any other answer stops the new
 * underlag: posting it on top would leave the earlier uppgifter in the
 * draft. Null when the way is clear.
 */
async function removeSupersededInlamning(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  settings: ExtensionContext['settings'],
  period: string,
): Promise<AgiStepFailure | null> {
  const tracked = parseTrackedAgiInlamning(await settings.get<unknown>(agiInlamningKey(period)))
  if (!tracked) return null
  const removed = await agiTaBortSparadInlamning(
    supabase,
    userId,
    companyId,
    tracked.arbetsgivare,
    tracked.period,
    tracked.inlamningId,
  )
  if (removed.ok) {
    await settings.clear(agiInlamningKey(period))
    // Its signing link leads nowhere now, also when the new underlag is refused.
    await settings.clear(`agi_submission_${period}`)
    return null
  }
  const serviceDown = SKV_SERVICE_DOWN.has(removed.status)
  return {
    ok: false,
    // Skatteverket's service down reads as it does for the underlag itself:
    // the commit service then lets the operation wait.
    code: serviceDown ? 'SKATTEVERKET_SUBMIT_REJECTED' : 'AGI_SUPERSEDED_INLAMNING_NOT_REMOVED',
    httpStatus: serviceDown ? removed.status : 409,
    recoverable: serviceDown,
    error:
      `Det tidigare AGI-underlaget för ${period.slice(0, 4)}-${period.slice(4)} ligger kvar som utkast hos Skatteverket ` +
      `och gick inte att ta bort (${removed.error.replace(/[.\s]+$/, '')}). Det nya underlaget skickades därför inte in: ` +
      'uppgifter ur det tidigare kunde annars följa med när deklarationen signeras. Försök igen om en stund, eller ta ' +
      'bort utkastet i Skatteverkets e-tjänst Arbetsgivardeklaration och skicka sedan igen.',
    ...(removed.body?.kod ? { skvKod: removed.body.kod } : {}),
  }
}

/**
 * Answers to the upload that come from the way there and back, not from its
 * handling: an internal error or a timeout after Skatteverket may have taken
 * the underlag in. A 503 is a service that took nothing.
 */
const UPLOAD_OUTCOME_UNKNOWN = new Set([500, 502, 504])

/** Why the period's upload was not started (claimAgiUpload). */
function uploadNotClaimed(reason: 'under_way' | 'earlier_unanswered', period: string): AgiStepFailure {
  const month = `${period.slice(0, 4)}-${period.slice(4)}`
  return reason === 'under_way'
    ? {
        ok: false,
        code: 'AGI_UPLOAD_UNDER_WAY',
        httpStatus: 409,
        recoverable: true,
        error: `AGI för ${month} skickas redan till Skatteverket. Vänta ett par minuter och uppdatera sidan.`,
      }
    : {
        ok: false,
        code: 'AGI_EARLIER_UPLOAD_UNANSWERED',
        httpStatus: 409,
        recoverable: false,
        error:
          `Förra gången AGI för ${month} skickades kom det inget svar från Skatteverket, och underlaget har ändrats sedan dess. ` +
          'Det förra kan ligga kvar som utkast, och då kan uppgifter ur det följa med när deklarationen signeras. Öppna ' +
          `Skatteverkets e-tjänst Arbetsgivardeklaration, ta bort utkastet för ${month} om det finns ett, och skicka sedan igen.`,
      }
}

/**
 * Step 1: bring the run's underlag up to date (refreshAgiUnderlag: an unfiled
 * declaration is regenerated from current data, so a generator fix reaches
 * an XML stored before it), claim the period's upload (claimAgiUpload), take
 * its earlier inlämning out of Eget utrymme (removeSupersededInlamning), POST
 * it and poll kontrollresultat
 * until it settles. A refusal at kontroll marks the run's declaration rejected and
 * carries Skatteverket's kontrollsvar. A success says whether the stored
 * XML was replaced (underlagRegenerated).
 */
export async function submitAgiUnderlag(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  settings: ExtensionContext['settings'],
  salaryRunId: string,
  options: AgiSubmitChainOptions = {},
): Promise<AgiUnderlagStepResult> {
  const refreshed = await refreshAgiUnderlag(supabase, companyId, userId, salaryRunId)
  if (!refreshed.ok) {
    // The fresh generation refused (incomplete data, a period conflict, ...):
    // nothing is posted, and never the stale stored XML in its place.
    return {
      ok: false,
      code: refreshed.code,
      httpStatus: refreshed.httpStatus,
      recoverable: false,
      error: refreshed.error,
      ...(refreshed.details ? { details: refreshed.details } : {}),
    }
  }
  const { arbetsgivare, period, xml, periodYear, periodMonth } = await buildAgiUnderlag(supabase, companyId, salaryRunId)
  const target: AgiRunTarget = { salaryRunId, arbetsgivare, period, periodYear, periodMonth }
  const scope = { agRegistreradId: arbetsgivare, redovisningsperiod: period }

  const claim = await claimAgiUpload(supabase, userId, companyId, period, xml)
  if (!claim.ok) return uploadNotClaimed(claim.reason, period)
  let superseded: AgiStepFailure | null
  try {
    superseded = await removeSupersededInlamning(supabase, userId, companyId, settings, period)
  } catch (err) {
    await claim.settle('answered')
    throw err
  }
  if (superseded) {
    await claim.settle('answered')
    return superseded
  }

  let submit: Awaited<ReturnType<typeof agiPostUnderlag>>
  try {
    submit = await agiPostUnderlag(supabase, userId, companyId, xml, scope)
  } catch (err) {
    // A refused sign-in took nothing in. Anything else (no answer in time, an
    // answer that cannot be read) says nothing about whether the underlag is
    // in Eget utrymme now.
    await claim.settle(err instanceof SkatteverketAuthError ? 'answered' : 'unanswered')
    throw err
  }
  if (!submit.ok) {
    await claim.settle(UPLOAD_OUTCOME_UNKNOWN.has(submit.status) ? 'unanswered' : 'answered')
    return {
      ok: false,
      code: 'SKATTEVERKET_SUBMIT_REJECTED',
      httpStatus: submit.status,
      recoverable: false,
      error: submit.error,
      ...(submit.body?.kod ? { skvKod: submit.body.kod } : {}),
    }
  }
  const inlamningId = submit.data.inlamningId
  // Tracked until it is signed or taken out again: one refused at kontroll is
  // not in Eget utrymme, and removing it later answers 404.
  await settings.set(agiInlamningKey(period), { inlamningId, arbetsgivare, period, salaryRunId, postedAt: new Date().toISOString() })
  await claim.settle('answered')
  await settings.set(
    `agi_submission_${period}`,
    JSON.stringify({ status: 'underlag_submitted', arbetsgivare, period, salaryRunId, inlamningId, updatedAt: new Date().toISOString() }),
  )

  const extraPolls = options.extraPolls ?? 2
  const interval = options.pollIntervalMs ?? 750
  let kontroll = await agiGetKontrollresultat(supabase, userId, companyId, inlamningId, scope)
  for (let i = 0; i < extraPolls && kontroll.ok && kontroll.data.status === 'PROCESSING'; i++) {
    await sleep(interval)
    kontroll = await agiGetKontrollresultat(supabase, userId, companyId, inlamningId, scope)
  }
  if (!kontroll.ok) {
    return { ok: false, code: 'SKATTEVERKET_SUBMIT_REJECTED', httpStatus: kontroll.status, recoverable: false, error: kontroll.error }
  }
  if (kontroll.data.status === 'PROCESSING') {
    return {
      ok: false,
      code: 'SKATTEVERKET_PROCESSING',
      httpStatus: 202,
      recoverable: true,
      error: 'Skatteverket bearbetar fortfarande AGI-underlaget. Försök igen om en stund.',
    }
  }
  if (kontroll.data.status === 'DONE_REJECTED' || kontroll.data.status === 'DONE_FAILED') {
    // Nothing landed in Eget utrymme: the declaration must not sit at
    // 'generated' while Skatteverket's own state shows it failed.
    await flipRunDeclaration(supabase, companyId, target, 'rejected', ['generated', 'pending_signature', 'exported'])
    // Skatteverket's kontrollsvar rides along (personnummer masked) so the
    // reader sees which fields were refused, not only that they were.
    const kontrollrapport = summarizeAgiKontrollrapport(kontroll.data)
    const firstError = firstAgiKontrollMessage(kontrollrapport)
    // The period record has said underlag_submitted since the POST above.
    // Left there, the panel offered the granskningsunderlag step for an
    // underlag Skatteverket refused (PH 217): record the refusal instead.
    await settings.set(
      `agi_submission_${period}`,
      JSON.stringify({
        status: 'underlag_rejected',
        arbetsgivare,
        period,
        salaryRunId,
        inlamningId,
        meddelande: firstError,
        updatedAt: new Date().toISOString(),
      }),
    )
    return {
      ok: false,
      code: 'AGI_KONTROLL_REJECTED',
      httpStatus: 422,
      recoverable: false,
      error: firstError
        ? `Skatteverket avvisade AGI-underlaget vid kontroll: ${firstError.replace(/[.\s]+$/, '')}. Åtgärda felen och skapa AGI:n på nytt.`
        : 'Skatteverket avvisade AGI-underlaget vid kontroll. Åtgärda felen och skapa AGI:n på nytt.',
      details: { kontrollrapport: kontrollrapport ?? { kontrollresultat_status: kontroll.data.status } },
    }
  }
  return {
    ok: true,
    target,
    inlamningId,
    kontrollrapport: summarizeAgiKontrollrapport(kontroll.data),
    underlagRegenerated: refreshed.outcome === 'replaced',
  }
}

/**
 * Step 2: skapaGranskningsunderlag with the period locked, the Mina Sidor
 * signing link. Flips the run's declaration to pending_signature once
 * Skatteverket holds a signable draft.
 */
export async function createAgiSigningLink(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  settings: ExtensionContext['settings'],
  target: AgiRunTarget,
): Promise<AgiSigningLinkStepResult> {
  const { arbetsgivare, period } = target
  const gransk = await agiSkapaGranskningsunderlag(supabase, userId, companyId, arbetsgivare, period, { lasPeriod: true })
  if (!gransk.ok) {
    return {
      ok: false,
      code: 'SKATTEVERKET_SUBMIT_REJECTED',
      httpStatus: gransk.status,
      recoverable: false,
      error: gransk.error,
      ...(gransk.body?.kod ? { skvKod: gransk.body.kod } : {}),
    }
  }
  // SKV's tillstand (skapagranskningsunderlagsvar.json): LOCKED_FOR_SIGNING
  // and UNLOCKED can be signed; INCORRECT_DATA carries a felrapport link;
  // RECEIVING, CALCULATING and the like are still processing. Keyed on
  // tillstand alone, never on the HTTP status.
  const tillstand = gransk.data.tillstand
  const canSign = tillstand === 'LOCKED_FOR_SIGNING' || tillstand === 'UNLOCKED'
  await settings.set(
    `agi_submission_${period}`,
    JSON.stringify({
      status: canSign ? 'awaiting_signing' : 'underlag_rejected',
      arbetsgivare,
      period,
      signeringslank: gransk.data.link,
      tillstand,
      meddelande: gransk.data.meddelande,
      updatedAt: new Date().toISOString(),
    }),
  )
  if (tillstand === 'INCORRECT_DATA') {
    return {
      ok: false,
      code: 'AGI_GRANSKNING_INCORRECT',
      httpStatus: 422,
      recoverable: false,
      error: gransk.data.meddelande || 'Skatteverket avvisade granskningsunderlaget. Åtgärda felen och skapa AGI:n på nytt.',
    }
  }
  if (!canSign) {
    return {
      ok: false,
      code: 'SKATTEVERKET_PROCESSING',
      httpStatus: 202,
      recoverable: true,
      error: gransk.data.meddelande || 'Skatteverket bearbetar fortfarande underlaget. Försök igen om en stund.',
    }
  }

  await flipRunDeclaration(supabase, companyId, target, 'pending_signature', ['generated', 'rejected'])
  return { ok: true, signingUrl: gransk.data.link, tillstand }
}

/**
 * The run's target for step 2 on its own (the panel's "Skapa signeringslänk"
 * after a step-1 success): the same arbetsgivare and period step 1 posted.
 */
export async function agiRunTarget(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string,
): Promise<AgiRunTarget> {
  const { arbetsgivare, period, periodYear, periodMonth } = await buildAgiUnderlag(supabase, companyId, salaryRunId)
  return { salaryRunId, arbetsgivare, period, periodYear, periodMonth }
}

/** Both steps in order: what "Skicka för signering" and MCP approval run. */
export async function submitAgiChain(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  settings: ExtensionContext['settings'],
  salaryRunId: string,
  options: AgiSubmitChainOptions = {},
): Promise<AgiSubmitChainResult> {
  const underlag = await submitAgiUnderlag(supabase, userId, companyId, settings, salaryRunId, options)
  if (!underlag.ok) return underlag
  const link = await createAgiSigningLink(supabase, userId, companyId, settings, underlag.target)
  if (!link.ok) return link
  return {
    ok: true,
    signingUrl: link.signingUrl,
    arbetsgivare: underlag.target.arbetsgivare,
    period: underlag.target.period,
    inlamningId: underlag.inlamningId,
    tillstand: link.tillstand,
    underlagRegenerated: underlag.underlagRegenerated,
  }
}
