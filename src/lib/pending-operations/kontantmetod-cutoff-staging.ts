/**
 * The staged proposal of the kontantmetoden year-end cut-off
 * (./kontantmetod-cutoff.ts, BFL 5 kap 2 §): what an approval of
 * post_kontantmetod_cutoff posts, read and checked before anything is staged.
 *
 * One definition for every door that stages it: the MCP tool
 * gnubok_post_kontantmetod_cutoff, and the button on the year-end Kontroll
 * step (POST /api/bookkeeping/fiscal-periods/:id/kontantmetod-cutoff). Each
 * door writes the row its own way; the title, params, preview and compliance
 * note come from here, so a proposal reads the same whoever staged it and the
 * approval's fingerprint check (commitPostKontantmetodCutoff) holds for both.
 *
 * Refusals are thrown: a Swedish sentence when the period or the invoices are
 * not in a state to carry, a coded refusal (lib/errors/refusal.ts) for what a
 * person has to decide or correct first. Each also carries what it tells a
 * person in the app, in Swedish and English, with the filed VAT periods to
 * acknowledge (kontantmetodCutoffRefusalForPerson). A failure that carries
 * none (a read that failed, also a lock state that could not be read:
 * kontantmetodCutoffReadFailed) is not a refusal, and the app answers it as
 * the error it is.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseEntityType } from '@/lib/company/entity-type'
import { hasEnded, todayIsoStockholm } from '@/lib/dates/iso'
import { codedRefusal } from '@/lib/errors/refusal'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { stagedTitle, type StagedTitle } from '@/lib/pending-operations/staged-title'
import {
  describeFiledVatPeriodsSv,
  kontantmetodCutoffPreflight,
  kontantmetodCutoffWriteDates,
} from '@/lib/vat/kontantmetod-cutoff-preflight'
import {
  assessKontantmetodCutoff,
  cutoffPreviewFingerprint,
  KontantmetodManualCarryError,
  legacyKontantmetodVandningWarning,
  manualCarryInputOf,
  overpaidInvoicesNote,
  previewPaidBeforePostingCorrections,
  resolveKontantmetodManualCarries,
  uncarriableInvoicesMessage,
  undatedSettlementsNote,
} from '@/lib/core/bookkeeping/kontantmetod-cutoff'
import { namedReferences } from '@/lib/core/bookkeeping/kontantmetod-cutoff-texts'

export interface KontantmetodCutoffStagingInput {
  fiscalPeriodId: string
  /** tax_period labels of filed VAT periods the person agreed to correct. */
  acknowledgedFiledVatPeriods: string[]
  /** Invoices of an earlier legacy cut-off the accountant decided to carry anyway. */
  acknowledgedLegacyInvoiceIds: string[]
  /** The accountant's written ROT/RUT carries, as sent (validated here). */
  manualCarries?: unknown
}

/** What the door stages: the row's title, params and preview, and the approver's note. */
export interface KontantmetodCutoffStaging {
  title: StagedTitle
  params: Record<string, unknown>
  preview: Record<string, unknown>
  /** The period end: the date whose period status the answer reports. */
  periodEnd: string
  complianceNote?: string
}

/** What a refusal tells a person in the app. */
export interface KontantmetodCutoffRefusalForPerson {
  messageSv: string
  messageEn: string
  /** tax_period labels to acknowledge; empty unless the refusal is a filed VAT period. */
  filedVatPeriods: string[]
}

// A symbol, not a field: the MCP door renders the thrown error from its own
// fields (tool-result.ts), so this one never changes what an agent reads.
const FOR_PERSON = Symbol('kontantmetodCutoffRefusalForPerson')

/** `err` with what it tells a person in the app attached. */
export function withRefusalForPerson<E extends Error>(err: E, forPerson: KontantmetodCutoffRefusalForPerson): E {
  return Object.assign(err, { [FOR_PERSON]: forPerson })
}

/** What a refusal thrown by prepareKontantmetodCutoffStaging tells a person, or null for any other failure. */
export function kontantmetodCutoffRefusalForPerson(err: unknown): KontantmetodCutoffRefusalForPerson | null {
  if (typeof err !== 'object' || err === null) return null
  return (err as { [FOR_PERSON]?: KontantmetodCutoffRefusalForPerson })[FOR_PERSON] ?? null
}

// A lock state that could not be read: the agent reads it as the coded
// refusal it always was (retryable by its own text), the app as a failed read.
const READ_FAILED = Symbol('kontantmetodCutoffReadFailed')

/** `err` marked as a read that failed behind a coded refusal. */
export function withReadFailed<E extends Error>(err: E): E {
  return Object.assign(err, { [READ_FAILED]: true })
}

/** Whether `err` is a read that failed behind a coded refusal: retryable, nothing to correct. */
export function kontantmetodCutoffReadFailed(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { [READ_FAILED]?: true })[READ_FAILED] === true
}

/** A refusal whose own sentence is Swedish, with its English for a person. */
function refusedInSwedish(err: Error, messageEn: string): Error {
  return withRefusalForPerson(err, { messageSv: err.message, messageEn, filedVatPeriods: [] })
}

/** 'L-1, L-2 and 3 more': namedReferences in English. */
function namedReferencesEn(references: readonly string[]): string {
  const shown = references.slice(0, 10).join(', ')
  return references.length > 10 ? `${shown} and ${references.length - 10} more` : shown
}

/**
 * A coded refusal with its registry sentences for a person, naming the
 * invoices (the agent's English names the tools to call instead). References
 * that carry a Swedish reason are given per language.
 */
function refusedByCode(
  err: Error,
  references: readonly string[] | { sv: readonly string[]; en: readonly string[] },
  extra?: { sv: string; en: string },
): Error {
  const entry = getErrorEntry(String((err as { code?: unknown }).code))
  const { sv: referencesSv, en: referencesEn } = 'sv' in references ? references : { sv: references, en: references }
  return withRefusalForPerson(err, {
    messageSv: [entry?.message_sv ?? err.message, `Fakturor: ${namedReferences(referencesSv)}.`, extra?.sv]
      .filter(Boolean).join(' '),
    messageEn: [entry?.message_en ?? err.message, `Invoices: ${namedReferencesEn(referencesEn)}.`, extra?.en]
      .filter(Boolean).join(' '),
    filedVatPeriods: [],
  })
}

/** undatedSettlementsNote in English, for a person. */
function undatedSettlementsNoteEn(count: number, periodEnd: string): string | null {
  if (count <= 0) return null
  return count === 1
    ? `1 invoice has no payment date: the cut-off assumes it had the same payment status on ${periodEnd} as today. Check against the bank that it was not paid after ${periodEnd}.`
    : `${count} invoices have no payment date: the cut-off assumes they had the same payment status on ${periodEnd} as today. Check against the bank that none of them was paid after ${periodEnd}.`
}

/** overpaidInvoicesNote in English, for a person. */
function overpaidInvoicesNoteEn(references: readonly string[]): string | null {
  if (references.length === 0) return null
  const one = references.length === 1
  return (
    `${one ? '1 invoice was' : `${references.length} invoices were`} paid more than ${one ? 'its' : 'their'} amount at the end of the fiscal year and ${one ? 'is' : 'are'} therefore not carried: ${namedReferencesEn(references)}. ` +
    `Check the payments on ${one ? 'the invoice' : 'the invoices'}.`
  )
}

/**
 * The proposal for the cut-off of one fiscal period, or null when the period
 * is not one of the company's. Reads only; throws a refusal when nothing can
 * be staged as it stands.
 */
export async function prepareKontantmetodCutoffStaging(
  supabase: SupabaseClient,
  companyId: string,
  input: KontantmetodCutoffStagingInput,
): Promise<KontantmetodCutoffStaging | null> {
  const { fiscalPeriodId } = input
  // Once each, whichever door sent them.
  const acknowledgedFiledVatPeriods = [...new Set(input.acknowledgedFiledVatPeriods)]
  const acknowledgedLegacyInvoiceIds = [...new Set(input.acknowledgedLegacyInvoiceIds)]

  const [{ data: period, error: periodError }, { data: settings, error: settingsError }] = await Promise.all([
    supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end, is_closed, locked_at')
      .eq('id', fiscalPeriodId)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase
      .from('company_settings')
      .select('accounting_method, entity_type')
      .eq('company_id', companyId)
      .maybeSingle(),
  ])

  // An id that is no uuid names no period (Postgres 22P02): the agent is sent
  // to list the periods, as before the move.
  if (periodError?.code === '22P02') return null
  // A failed read is no answer: neither "no such period" nor "not the cash method".
  if (periodError || settingsError) {
    throw new Error(
      `Kontantmetodens bokslutsavgränsning kunde inte läsa ${periodError ? 'räkenskapsperioden' : 'företagets inställningar'}: ` +
        (periodError ?? settingsError)?.message,
    )
  }
  if (!period) return null
  if (period.is_closed || period.locked_at) {
    throw refusedInSwedish(new Error('Räkenskapsperioden är stängd eller låst'), 'The fiscal year is closed or locked.')
  }
  if (!hasEnded(period.period_end, todayIsoStockholm())) {
    throw refusedInSwedish(
      new Error('Kontantmetodens bokslutsavgränsning kan bokföras först efter periodens slut'),
      'The cash method year-end cut-off can be booked only after the fiscal year has ended.',
    )
  }
  if (settings?.accounting_method !== 'cash') {
    throw refusedInSwedish(new Error('Företaget använder inte kontantmetoden'), 'The company does not use the cash method.')
  }

  const entityType = parseEntityType(settings.entity_type)
  // Per invoice (#3440) the cut-off needs no next period: there is no
  // vändning, every carry is dated on this period's end.
  const assessment = await assessKontantmetodCutoff(
    supabase,
    companyId,
    period,
    null,
    entityType,
    { acknowledgedLegacyInvoiceIds },
  )
  if (assessment.mode === 'legacy') {
    throw refusedInSwedish(
      new Error(
        'Perioden har redan en äldre bokslutsavgränsning med vändning. Den bedöms som tidigare och inget nytt bokförs i den; rätta den manuellt om reskontran har ändrats.',
      ),
      'The fiscal year already has an older cut-off with a reversal. It is judged as before and nothing new is booked in it; correct it by hand if the ledgers have changed.',
    )
  }
  const { collection } = assessment
  if (collection.unknownVatTreatment.length > 0) {
    throw refusedInSwedish(
      new Error(
        `${collection.unknownVatTreatment.length} fakturor saknar momsinställning: ` +
          `${collection.unknownVatTreatment.slice(0, 10).join(', ')}. Komplettera dem och försök igen.`,
      ),
      `${collection.unknownVatTreatment.length} invoices have no VAT setting: ` +
        `${namedReferencesEn(collection.unknownVatTreatment)}. Complete them and try again.`,
    )
  }
  if (collection.strayVatOnZeroRate.length > 0) {
    throw refusedInSwedish(
      new Error(
        `${collection.strayVatOnZeroRate.length} fakturor har moms trots en momsfri momsinställning: ` +
        `${collection.strayVatOnZeroRate.slice(0, 10).join(', ')}. Rätta dem och försök igen.`,
      ),
      `${collection.strayVatOnZeroRate.length} invoices carry VAT although their VAT setting is exempt: ` +
        `${namedReferencesEn(collection.strayVatOnZeroRate)}. Correct them and try again.`,
    )
  }
  if (collection.rowlessSupplierInvoices.length > 0) {
    throw refusedByCode(
      codedRefusal(
        'KONTANTMETOD_CUTOFF_ROWLESS_SUPPLIER_INVOICE',
        `${collection.rowlessSupplierInvoices.length} supplier invoice(s) unpaid at the year end have no rows, so no cost account or moms can be carried: ` +
          `${collection.rowlessSupplierInvoices.slice(0, 10).join(', ')}. Add their rows, or link the verifikat that already booked them, then stage again.`,
      ),
      collection.rowlessSupplierInvoices,
    )
  }
  // Disclosed wherever the cut-off is shown, including when the
  // assumption leaves nothing to post: that answer rests on it too.
  const undatedNote = undatedSettlementsNote(collection.undatedSettlements.length, period.period_end)
  // Invoices paid beyond their amount are carried by nobody: said, never blocking.
  const overpaidNote = overpaidInvoicesNote(collection.overpaid)
  // Invoices whose own data gives no carry: named with why, the others go on.
  const uncarriableNote = uncarriableInvoicesMessage(collection.uncarriable)

  let manualPlans
  try {
    manualPlans = resolveKontantmetodManualCarries(collection, input.manualCarries)
  } catch (err) {
    if (err instanceof KontantmetodManualCarryError) {
      throw codedRefusal(err.code, `The manual carry was refused, nothing was staged: ${err.message}`)
    }
    throw err
  }
  const manuallyCarried = new Set(manualPlans.map((plan) => plan.invoiceId))
  const rotPartialLeft = collection.rotPartialManualInvoices
    .filter((item) => !manuallyCarried.has(item.invoiceId))
    .map((item) => item.reference)
  const allPlans = [...assessment.plans, ...manualPlans]

  const { corrections, refusals } = await previewPaidBeforePostingCorrections(
    supabase,
    companyId,
    collection.paidBeforePosting,
    assessment.plans,
  )
  const manualPayments = [
    ...collection.paidBeforePostingManual.map((m) => ({
      side: m.side,
      invoice_id: m.invoiceId,
      reference: m.reference,
      cash_entry_id: m.entryId,
      entry_date: m.entryDate,
      reason: m.reason,
    })),
    ...refusals.map((r) => ({
      side: r.side,
      invoice_id: r.invoiceId,
      reference: r.reference,
      cash_entry_id: r.entryId,
      entry_date: r.entryDate,
      reason: r.reason,
    })),
  ]

  if (allPlans.length === 0 && corrections.length === 0) {
    // Nothing automatic left. What remains (if anything) needs a person;
    // name the first kind by its code so the agent can branch on it.
    if (collection.uncarriable.length > 0) {
      throw refusedByCode(
        codedRefusal(
          'KONTANTMETOD_CUTOFF_INVOICE_NOT_CARRIABLE',
          `${collection.uncarriable.length} invoice(s) unpaid at the year end cannot be carried as they stand: ` +
            `${collection.uncarriable.slice(0, 10).map((u) => `${u.reference} (${u.reason})`).join(', ')}. Nothing was staged. ` +
            'Correct each invoice as its reason says, then stage again: a 244x row that holds the cost is moved to its cost account (gnubok_update_supplier_invoice_item_account); a 244x row beside rows that already add up to the invoice is its own skuld and has to be removed, which support does; a foreign invoice needs its exchange rate; rows that do not add up to the invoice need correcting.',
        ),
        // The reasons are Swedish; the registry's English names the three kinds.
        {
          sv: collection.uncarriable.map((u) => `${u.reference} (${u.reason})`),
          en: collection.uncarriable.map((u) => u.reference),
        },
      )
    }
    const legacyRefs = collection.legacyCovered.map((c) => c.reference)
    if (legacyRefs.length > 0) {
      throw refusedByCode(
        codedRefusal(
          'KONTANTMETOD_LEGACY_COVERED',
          `${legacyRefs.length} invoices were already covered by an earlier legacy cut-off with vändning: ${legacyRefs.slice(0, 10).join(', ')}. Nothing was staged. Ask the accountant whether to carry them; if so, stage again with acknowledge_legacy_invoice_ids.`,
        ),
        legacyRefs,
      )
    }
    if (rotPartialLeft.length > 0) {
      throw refusedByCode(
        codedRefusal(
          'KONTANTMETOD_CUTOFF_ROT_PARTIAL_MANUAL',
          `${rotPartialLeft.length} ROT/RUT invoices were partly paid in the closed year and cannot be carried by rule: ${rotPartialLeft.slice(0, 10).join(', ')}. Nothing was staged. Have the accountant write each open part and stage again with manual_carries.`,
        ),
        rotPartialLeft,
      )
    }
    if (manualPayments.length > 0) {
      // Nothing is written, but a manual verifikat dated in a filed VAT
      // period still needs a corrected momsdeklaration: name it here as
      // the staged result would, or a re-run hides it.
      const manualPreflight = await kontantmetodCutoffPreflight(supabase, companyId, {
        dates: [],
        manualCorrectionDates: manualPayments
          .map((m) => m.entry_date)
          .filter((date): date is string => !!date),
      })
      const amendedVatPeriodsRequired = manualPreflight.ok ? manualPreflight.amendedVatPeriodsRequired : []
      const amendedNote = amendedVatPeriodsRequired.length > 0
        ? ` A corrected momsdeklaration is required for the filed VAT periods these verifikat fall in (amended_vat_periods_required): ${amendedVatPeriodsRequired.map((p) => `${p.tax_period} (filed ${p.filed_on})`).join(', ')}.`
        : ''
      throw refusedByCode(
        Object.assign(
          codedRefusal(
            'KONTANTMETOD_CUTOFF_PAID_BEFORE_POSTING_MANUAL',
            `${manualPayments.length} payments after period end cannot be corrected by rule: ${manualPayments.slice(0, 10).map((m) => `${m.reference} (${m.reason})`).join(', ')}. Nothing was staged.${amendedNote}`,
          ),
          { amended_vat_periods_required: amendedVatPeriodsRequired },
        ),
        [...new Set(manualPayments.map((m) => m.reference))],
        amendedVatPeriodsRequired.length > 0
          ? {
              sv: `En rättad momsdeklaration behövs för ${describeFiledVatPeriodsSv(amendedVatPeriodsRequired)}, där de rättade verifikaten hamnar.`,
              en: `A corrected VAT return is needed for ${amendedVatPeriodsRequired.map((p) => `${p.tax_period} (filed ${p.filed_on})`).join(', ')}, where the corrected vouchers fall.`,
            }
          : undefined,
      )
    }
    if (assessment.postings.hasAny) {
      throw refusedInSwedish(
        new Error('Kontantmetodens bokslutsavgränsning är redan bokförd för perioden: inga fler fakturor att årsomföra.'),
        'The cash method year-end cut-off is already booked for the fiscal year: no more invoices to carry.',
      )
    }
    const nothingNotes = [undatedNote, overpaidNote].filter((note): note is string => !!note)
    const nothingNotesEn = [
      undatedSettlementsNoteEn(collection.undatedSettlements.length, period.period_end),
      overpaidInvoicesNoteEn(collection.overpaid),
    ].filter((note): note is string => !!note)
    throw refusedInSwedish(
      new Error(
        nothingNotes.length > 0
          ? `Inga obetalda kund- eller leverantörsfakturor finns vid periodens slut. ${nothingNotes.join(' ')}`
          : 'Inga obetalda kund- eller leverantörsfakturor finns vid periodens slut',
      ),
      ['No customer or supplier invoices were unpaid at the end of the fiscal year.', ...nothingNotesEn].join(' '),
    )
  }

  const preflight = await kontantmetodCutoffPreflight(supabase, companyId, {
    dates: kontantmetodCutoffWriteDates(period.period_end, allPlans, corrections),
    acknowledgedFiledVatPeriods,
    manualCorrectionDates: manualPayments
      .map((m) => m.entry_date)
      .filter((date): date is string => !!date),
  })
  if (!preflight.ok) {
    if (preflight.code === 'KONTANTMETOD_CUTOFF_PERIOD_LOCKED' && preflight.reason === 'lookup_failed') {
      throw withReadFailed(codedRefusal(preflight.code, preflight.message_en))
    }
    // The person in the app reads the pre-flight's own Swedish sentence and
    // the filed tax periods they can acknowledge; the agent reads message_en.
    throw withRefusalForPerson(
      codedRefusal(preflight.code, preflight.message_en),
      preflight.code === 'KONTANTMETOD_CUTOFF_VAT_PERIOD_FILED'
        ? {
            messageSv: preflight.message_sv,
            messageEn:
              `The cut-off changes the VAT of periods whose VAT return is already filed: ${preflight.filed.map((p) => `${p.tax_period} (filed ${p.filed_on})`).join(', ')}. ` +
              'Prepare it anyway to book it, then file a corrected VAT return for each of them.',
            filedVatPeriods: preflight.filed.map((p) => p.tax_period),
          }
        : {
            messageSv: preflight.message_sv,
            // A date with no fiscal year is no lock: say what it is, as the
            // Swedish does.
            messageEn:
              preflight.reason === 'no_fiscal_period'
                ? `The cash method year-end cut-off has to book on ${preflight.date}, and no fiscal year covers that date. Nothing was staged.`
                : `${getErrorEntry(preflight.code)?.message_en ?? preflight.message_en} Date: ${preflight.date}.`,
            filedVatPeriods: [],
          },
    )
  }

  const entries = allPlans.map((plan) => ({
    kind: plan.mode === 'manual' ? 'manual_carry' : 'carry',
    side: plan.side,
    invoice_id: plan.invoiceId,
    reference: plan.reference,
    credit_note: plan.creditNote,
    mode: plan.mode,
    fiscal_period_id: fiscalPeriodId,
    entry_date: period.period_end,
    description: plan.description,
    notes: plan.notes,
    total: plan.total,
    lines: plan.lines,
  }))
  const correctionPreviews = corrections.map((c) => ({
    side: c.side,
    invoice_id: c.invoiceId,
    reference: c.reference,
    cash_entry_id: c.entryId,
    entry_date: c.entryDate,
    carry_entry_id: c.carryEntryId,
    storno_lines: c.stornoLines,
    corrected_lines: c.correctedLines,
  }))
  const legacyWarning = legacyKontantmetodVandningWarning(assessment.legacyCutoffs)
  const amendedNote = preflight.amendedVatPeriodsRequired.length > 0
    ? `Momsdeklarationen är redan inlämnad för ${describeFiledVatPeriodsSv(preflight.amendedVatPeriodsRequired)}. ` +
      'Efter bokföringen ska en rättad momsdeklaration lämnas för perioden. ' +
      'Är periodens momsredovisning redan bokförd, för den tillkommande momsen till 2650 med en kompletterande momsredovisning daterad i perioden.'
    : null
  const manualNote =
    rotPartialLeft.length + manualPayments.length + collection.legacyCovered.length + collection.uncarriable.length > 0
      ? 'Fakturor som inte kan hanteras automatiskt finns kvar (se manual i förhandsgranskningen): bokslutet blockeras tills de är hanterade.'
      : null
  const complianceNote = [uncarriableNote, overpaidNote, undatedNote, amendedNote, legacyWarning, manualNote]
    .filter((note): note is string => !!note)
    .join(' ')

  return {
    title: stagedTitle('post_kontantmetod_cutoff')`Kontantmetodens bokslutsavgränsning: ${period.name}`,
    params: {
      fiscal_period_id: fiscalPeriodId,
      period_end: period.period_end,
      entity_type: entityType,
      acknowledge_filed_vat_periods: acknowledgedFiledVatPeriods,
      acknowledge_legacy_invoice_ids: acknowledgedLegacyInvoiceIds,
      manual_carries: manualPlans.map(manualCarryInputOf),
      preview_fingerprint: cutoffPreviewFingerprint({
        collection,
        lines: assessment.lines,
        entityType,
        periodEnd: period.period_end,
        plans: allPlans,
        corrections,
        correctionRefusals: refusals,
        acknowledgedFiledVatPeriods,
        acknowledgedLegacyInvoiceIds,
      }),
    },
    preview: {
      fiscal_period_id: fiscalPeriodId,
      period_end: period.period_end,
      carry_count: entries.length,
      correction_count: correctionPreviews.length,
      entries,
      corrections: correctionPreviews,
      manual: {
        rot_partial: rotPartialLeft,
        paid_before_posting: manualPayments,
        legacy_covered: collection.legacyCovered.map((c) => ({
          side: c.side,
          invoice_id: c.invoiceId,
          reference: c.reference,
          legacy_period_end: c.legacyPeriodEnd,
        })),
        not_carriable: collection.uncarriable.map((u) => ({
          side: u.side,
          invoice_id: u.invoiceId,
          reference: u.reference,
          reason: u.reason,
        })),
      },
      legacy_cutoffs: assessment.legacyCutoffs.map((c) => ({
        fiscal_period_id: c.fiscalPeriodId,
        period_end: c.periodEnd,
      })),
      amended_vat_periods_required: preflight.amendedVatPeriodsRequired,
      acknowledged_filed_vat_periods: acknowledgedFiledVatPeriods,
      acknowledged_legacy_invoice_ids: acknowledgedLegacyInvoiceIds,
      undated_settlement_count: collection.undatedSettlements.length,
      undated_settlements_sample: collection.undatedSettlements.slice(0, 10),
    },
    periodEnd: period.period_end,
    ...(complianceNote ? { complianceNote } : {}),
  }
}
