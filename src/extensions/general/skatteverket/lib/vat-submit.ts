/**
 * Shared VAT "skicka för signering" chain: (kontrollera) -> POST /utkast ->
 * PUT /las -> signeringslänk.
 *
 * Two callers file through this module so they can never drift apart:
 *   - the one-click extension route `POST /declaration/submit` (index.ts),
 *     which runs the kontrollera pre-step so a declaration with validation
 *     errors is stopped before anything is written to Eget utrymme
 *   - the pending-operations commit service `commitSubmitVatDeclaration`
 *     (index.ts), where the staged figures were already reviewed and the
 *     chain starts at the utkast write
 *
 * The momsuppgift is recomputed here via buildMomsuppgift (recompute-at-
 * commit): the figures filed always equal what the preview showed for the
 * same ledger state. The completeness verdict (vatFilingVerdict, the web
 * UI's "Kontroll av underlaget" gate) runs on those figures before any call
 * to Skatteverket, on both callers: a blocked declaration stops at stage
 * `completeness` with nothing sent. Figures and verdict are read together by
 * readVatDeclarationForFiling, inside the SIE import's read lease; the panel's
 * "Spara utkast" (POST /declaration/draft) reads them the same way.
 *
 * SkatteverketAuthError propagates to the caller: the route maps it through
 * handleSkvError, the commit service through mapServiceError. Any other
 * refused call is read by readVatRefusal (lib/vat-refusal.ts): `error` is
 * what Skatteverket answered as a sentence, `skv` the same answer in fields.
 *
 * Audit: the transport writes one row per call under the labels
 * 'declaration/validate', 'declaration/draft' and 'declaration/lock', and
 * 'inlamnat' for the read of the filings on file after the lock
 * (vat-lock-state.ts). The reset guards read 'declaration/lock' with outcome
 * 'ok'; never relabel it.
 * Nothing here is labelled 'declaration/submit': filing is the user's BankID
 * signature at Skatteverket after the lock, not a call we make.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExtensionContext } from '@/lib/extensions/types'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { withSIEPeriodRead } from '@/lib/import/sie-period-read'
import {
  toCompletenessFindings,
  type VatCompletenessFinding,
  vatFilingVerdict,
  type VatFilingVerdict,
} from '@/lib/reports/vat-close-check'
import type { VatPeriodType } from '@/types'
import { skvRequest } from './api-client'
import { buildMomsuppgift, type VatDeclarationPrep } from './declaration-prep'
import { kontrollErrorCount, readKontrollResultat } from '@/lib/skatteverket/kontroll'
import { describeKontrollErrors, readVatRefusal, type VatRefusalDetails } from './vat-refusal'
import { lockedSubmissionState } from './vat-lock-state'
import type { SkatteverketKontrollResultat, SkatteverketUtkastResponse } from '../types'

export interface VatSubmitChainParams {
  periodType: VatPeriodType
  year: number
  period: number
  /** Räkenskapsår for helårsmoms: broken FYs end in their own month, not December. */
  fiscalPeriodId?: string
}

export type VatSubmitChainResult =
  | {
      ok: true
      signingUrl: string
      redovisare: string
      redovisningsperiod: string
      kontrollresultat: SkatteverketKontrollResultat | null
    }
  | {
      ok: false
      /**
       * Where the chain stopped. `completeness` is our own gate refusing
       * before any call to Skatteverket (`completenessChecks` names the
       * findings); `validation` failures happen before any write at
       * Skatteverket; `draft` failures leave nothing worth keeping (utkast
       * overwrites, so retrying the whole chain is safe); `lock` failures
       * leave a saved draft in Eget utrymme (`draftSaved: true`), so the
       * retry only needs the lock step.
       */
      stage: 'completeness' | 'validation' | 'draft' | 'lock'
      httpStatus: number
      error: string
      kontrollresultat: SkatteverketKontrollResultat | null
      draftSaved: boolean
      completenessChecks?: VatCompletenessFinding[]
      /**
       * Skatteverket's own answer when it refused the call (readVatRefusal):
       * its status, kod and messages in fields, beside the sentence in
       * `error`. Absent when the chain stopped for a reason of our own.
       */
      skv?: VatRefusalDetails
    }

/**
 * The failure every filing path answers when vatFilingVerdict blocks: the
 * registry's VAT_DECLARATION_INCOMPLETE sentence, with the findings attached.
 */
export function vatDeclarationIncompleteFailure(
  checks: Parameters<typeof toCompletenessFindings>[0],
): Extract<VatSubmitChainResult, { ok: false }> {
  return {
    ok: false, stage: 'completeness', httpStatus: 422,
    error: getErrorEntry('VAT_DECLARATION_INCOMPLETE')!.message_sv,
    kontrollresultat: null, draftSaved: false,
    completenessChecks: toCompletenessFindings(checks),
  }
}

/**
 * The momsdeklaration a door saves or sends to Skatteverket: the momsuppgift
 * from the books and the completeness verdict on it, read inside the SIE
 * import's read lease (withSIEPeriodRead). While an SIE import of the company
 * is unfinished nothing is read and the lease's refusal is thrown
 * (SIE_IMPORT_UNFINISHED), so no figures from half-imported books reach
 * Skatteverket. The verdict reads in the same lease, so it judges the ledger
 * state the figures describe. The lease is released before the caller's first
 * call to Skatteverket: the payload is this complete snapshot, and a late
 * answer from there cannot turn a successful call into an apparent failure
 * merely because the lease expired.
 */
export async function readVatDeclarationForFiling(
  supabase: SupabaseClient,
  companyId: string,
  params: VatSubmitChainParams,
): Promise<VatDeclarationPrep & { verdict: VatFilingVerdict }> {
  return withSIEPeriodRead(supabase, companyId, 'vat_submission', async () => {
    const prep = await buildMomsuppgift(supabase, companyId, params)
    return {
      ...prep,
      verdict: await vatFilingVerdict(supabase, companyId, prep.declaration, {
        fiscalPeriodId: params.fiscalPeriodId,
      }),
    }
  })
}

export async function submitVatDeclarationChain(
  ctx: ExtensionContext,
  params: VatSubmitChainParams,
  options: { validate?: boolean } = {}
): Promise<VatSubmitChainResult> {
  const { supabase, userId, companyId } = ctx
  const { redovisare, redovisningsperiod, momsuppgift, verdict } =
    await readVatDeclarationForFiling(supabase, companyId, params)

  // The web UI's "Kontroll av underlaget" gate, on the server: an incomplete
  // declaration (an ERROR finding, e.g. fiktiv moms without its basbelopp, the
  // FK004 shape Skatteverket rejects) is never sent, by any caller.
  if (verdict.blocked) return vatDeclarationIncompleteFailure(verdict.checks)

  // 0. Optional kontrollera pre-step: SKV validates the arithmetic without
  //    saving anything. ERROR-level findings abort the chain here, before
  //    any state exists at Skatteverket. Kontrollera answers the
  //    kontrollresultat itself (status and resultat at the top level, RAML
  //    200_kontrollresultat.raml), not nested as the utkast answer nests it:
  //    read as nested, it never stopped the chain.
  if (options.validate) {
    const kontrollera = await skvRequest(
      supabase, userId, companyId, 'POST', `/kontrollera/${redovisare}/${redovisningsperiod}`,
      { endpoint: 'declaration/validate', agRegistreradId: redovisare, redovisningsperiod },
      momsuppgift,
    )
    if (!kontrollera.ok) {
      const refusal = await readVatRefusal(kontrollera, 'validate')
      return {
        ok: false, stage: 'validation', httpStatus: refusal.status,
        error: refusal.message, skv: refusal.details,
        kontrollresultat: null, draftSaved: false,
      }
    }
    const kontroll = readKontrollResultat(await kontrollera.json())
    const errorCount = kontrollErrorCount(kontroll)
    if (errorCount > 0) {
      return {
        ok: false, stage: 'validation', httpStatus: 422,
        error: describeKontrollErrors(kontroll) ?? `Skatteverket hittade ${errorCount} valideringsfel i deklarationen.`,
        kontrollresultat: kontroll, draftSaved: false,
      }
    }
  }

  // 1. POST /utkast: save the draft to Eget utrymme. Overwrites any prior
  //    draft for the period, so retry after a mid-chain failure is safe.
  const utkast = await skvRequest(
    supabase, userId, companyId, 'POST', `/utkast/${redovisare}/${redovisningsperiod}`,
    { endpoint: 'declaration/draft', agRegistreradId: redovisare, redovisningsperiod },
    momsuppgift,
  )
  if (!utkast.ok) {
    const refusal = await readVatRefusal(utkast, 'draft')
    return {
      ok: false, stage: 'draft', httpStatus: refusal.status,
      error: refusal.message, skv: refusal.details,
      kontrollresultat: null, draftSaved: false,
    }
  }
  const utkastKontroll = readKontrollResultat(await utkast.json())

  // periodType/year/period ride along so the VAT kvittens cron can complete
  // the period's moms deadline without reverse-parsing redovisningsperiod.
  await ctx.settings.set(
    `submission_${redovisningsperiod}`,
    JSON.stringify({
      status: 'draft_saved', redovisare, redovisningsperiod,
      periodType: params.periodType, year: params.year, period: params.period,
      kontrollresultat: utkastKontroll, updatedAt: new Date().toISOString(),
    }),
  )

  // 2. PUT /las: lock for signing; returns the BankID signeringslänk.
  const las = await skvRequest(
    supabase, userId, companyId, 'PUT', `/las/${redovisare}/${redovisningsperiod}`,
    { endpoint: 'declaration/lock', agRegistreradId: redovisare, redovisningsperiod },
  )
  if (!las.ok) {
    // The saved draft's own ERROR findings are named with the refusal when
    // the lock's answer carries none of its own.
    const refusal = await readVatRefusal(las, 'lock', { kontrollresultat: utkastKontroll })
    return {
      ok: false, stage: 'lock', httpStatus: refusal.status,
      error: `Utkastet är sparat hos Skatteverket. ${refusal.message}`, skv: refusal.details,
      kontrollresultat: utkastKontroll, draftSaved: true,
    }
  }
  const lockedAt = new Date()
  const lasData = (await las.json()) as SkatteverketUtkastResponse
  if (!lasData.signeringsLank) {
    return {
      ok: false, stage: 'lock', httpStatus: 502,
      error: 'Skatteverket låste deklarationen men returnerade ingen signeringslänk.',
      kontrollresultat: utkastKontroll, draftSaved: true,
    }
  }

  // Persist locked state so the UI/poller can resume, through the same writer
  // as /declaration/lock: with the lock's time and the filings Skatteverket
  // already had, so an earlier filing is never taken for this one's signature.
  await ctx.settings.set(
    `submission_${redovisningsperiod}`,
    await lockedSubmissionState(ctx, {
      redovisare, redovisningsperiod, signeringsLank: lasData.signeringsLank,
      periodType: params.periodType, year: params.year, period: params.period,
    }, lockedAt),
  )

  return {
    ok: true,
    signingUrl: lasData.signeringsLank,
    redovisare,
    redovisningsperiod,
    kontrollresultat: utkastKontroll,
  }
}
