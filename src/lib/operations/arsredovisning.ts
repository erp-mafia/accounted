/**
 * Årsredovisning (annual report) workflow operations: the narrative texts,
 * the compliance profile answers, freezing a version for signing, the signer
 * roster and recorded signatures, and the iXBRL pre-flight. Rules live in
 * lib/bokslut/arsredovisning/workflow-service.ts and file-service.ts; the
 * dashboard routes under /api/bookkeeping/fiscal-periods/[id]/arsredovisning
 * call the same services.
 *
 * The PDF and the iXBRL (XHTML) document are v1-only file routes
 * (lib/api/v1/report-file-route.ts): an MCP read never answers file bytes.
 * gnubok_get_arsredovisning_files (./arsredovisning-files.ts) answers links
 * to them, and to the signed and filed copies, for the user's browser.
 *
 * Existing hand-written MCP reads stay as they are and are not duplicated
 * here: gnubok_preview_arsredovisning (the content), gnubok_validate_arsredovisning
 * (the compliance checks per stage), gnubok_list_arsredovisning_versions and
 * gnubok_get_arsredovisning_filing_status. gnubok_validate_arsredovisning_ixbrl
 * below is a different check: the Bolagsverket kontrollera rules on the
 * generated iXBRL document.
 *
 * The board's BankID signing: arsredovisning.request-signatures sends a locked
 * version to its signers (the MCP door stages it); each board member signs in
 * person, and their signature fills their slot. No door here signs.
 *
 * No MCP binding, on purpose: arsredovisning.record-signature. It records
 * that a named board member signed the legal document (evidence of a paper
 * original or an e-signature); a person, not an agent, attests that.
 *
 * An agent keeps the roster through proposals a person approves: adding a
 * board member (gnubok_add_arsredovisning_signature) and removing one added
 * by mistake or no longer on the board (gnubok_remove_arsredovisning_signature).
 * One roster, shown and bound: the roster is the unbound pending slots when
 * there are any, otherwise the slots of the version locked last, and the
 * next lock binds exactly that list. The first change after a lock starts
 * from the locked roster: the database copies it into unbound slots
 * (migration 20261208205500). So adding one person keeps everyone the locked
 * version had, and removing a person a locked version has bound takes them
 * off the copy, never off the version. The change reaches the document when
 * the roster is confirmed and a new version is locked; that version
 * supersedes the previous one when it awaits signatures or is signed.
 *
 * Filing with Bolagsverket is arsredovisning.file (./arsredovisning-filing.ts):
 * an agent stages it and the styrelseledamot or VD who signs the
 * fastställelseintyg approves it in Accounted, through the bolagsverket extension's own filing
 * path. They then sign the fastställelseintyg at Bolagsverket with BankID;
 * no door does that for them.
 */
import { z } from 'zod'
import type { SignatureRequest } from '@/lib/bokslut/arsredovisning/signature-service'
import type { NarrativeRow } from '@/lib/bokslut/arsredovisning/narrative-service'
import type { AnnualReportVersionSummary } from '@/lib/bokslut/arsredovisning/compliance-types'
import type { ComplianceResponse } from '@/lib/bokslut/arsredovisning/workflow-service'
import {
  SignatureSignedSchema,
  complianceShape,
  narrativeRule,
  narrativeShape,
  signatoryShape,
  versionShape,
} from '@/lib/bokslut/arsredovisning/workflow-schemas'
import { k3IxbrlReleased } from '@/lib/bokslut/ixbrl/k3-release'
import { hasScope, type ApiKeyScope } from '@/lib/auth/api-keys'
import { codedRefusal } from '@/lib/errors/refusal'
import { defineOperation, type OperationOutcome } from './types'
import { SigningRequestCreatedOut } from './signing-requests'
import { stagedTitle } from '@/lib/pending-operations/staged-title'

/*
 * The services load on first use: this module sits in the operation
 * registry, which the MCP server and the commit path import, and the report
 * builder behind these writes (and react-pdf behind the files) is a large
 * graph nobody else on those paths needs.
 */
const workflow = () => import('@/lib/bokslut/arsredovisning/workflow-service')
const boardSigning = () => import('@/lib/bokslut/arsredovisning/bankid-signing')
const files = () => import('@/lib/bokslut/arsredovisning/file-service')

const META = { request_id: 'req_…', api_version: '2026-05-12' }
const BASE = '/api/v1/companies/:companyId/fiscal-periods/:id/arsredovisning'

const FISCAL_PERIOD_ID = z
  .string()
  .uuid()
  .describe('The fiscal period (räkenskapsår) id, from GET /fiscal-periods.')

const SIGNATURE_ID = z
  .string()
  .uuid()
  .describe('The signer slot id (signature_id from GET .../arsredovisning/signatures).')

/** Keys other than the path ids: an update must change something. */
const hasField = (ids: string[]) => (body: Record<string, unknown>) =>
  Object.keys(body).some((key) => !ids.includes(key))

// ─────────────────────────────────────────────────────────────────
// Public shapes (qualified ids, no user ids)
// ─────────────────────────────────────────────────────────────────

const NarrativeOut = z
  .object({
    narrative_id: z.string().uuid(),
    fiscal_period_id: z.string().uuid(),
    description: z.string().nullable(),
    important_events: z.string().nullable(),
    resultatdisposition: z.string().nullable(),
    proposed_dividend: z.number().nullable(),
    agm_date: z.string().nullable(),
    long_term_debt_over_five_years: z.number().nullable(),
    securities_pledged: z.string().nullable(),
    contingent_liabilities: z.string().nullable(),
    parent_company_name: z.string().nullable(),
    parent_company_org_number: z.string().nullable(),
    parent_company_city: z.string().nullable(),
    medelantal_anstallda_override: z.number().int().nullable(),
    agm_disposition_outcome: z.enum(['proposal_approved', 'alternative_decision']).nullable(),
    agm_disposition_decision: z.string().nullable(),
    note_overrides: z.record(z.string(), z.string()),
    omit_kassaflodesanalys: z.boolean(),
    updated_at: z.string(),
  })
  .loose()

function narrativeOut(row: NarrativeRow) {
  const { id, company_id: _companyId, ...rest } = row
  return { narrative_id: id, ...rest }
}

const Loose = z.record(z.string(), z.unknown())

const ComplianceOut = z.object({
  profile: Loose.describe('The compliance profile answers and confirmation timestamps (annual_report_profile_id, not id).'),
  disclosures: Loose,
  eligibility: Loose.describe('K2 eligibility, size classification and digital filing eligibility.'),
  validation: Loose.describe('Draft-stage validation: ok, error_count, warning_count, issues.'),
  capabilities: Loose,
  report_summary: z.object({
    proposed_dividend: z.number().nullable(),
    distributable_equity: z.number().nullable(),
  }),
})

function complianceOut(data: ComplianceResponse): z.infer<typeof ComplianceOut> {
  const { id, company_id: _companyId, ...profile } = data.profile
  // The builder returns interfaces; TypeScript does not treat an interface
  // as assignable to Record<string, unknown>, so they are re-typed, unchanged.
  const loose = (value: object) => value as Record<string, unknown>
  return {
    profile: { annual_report_profile_id: id, ...profile },
    disclosures: loose(data.disclosures),
    eligibility: loose(data.eligibility),
    validation: loose(data.validation),
    capabilities: loose(data.capabilities),
    report_summary: data.report_summary,
  }
}

const VersionOut = z.object({
  annual_report_version_id: z.string().uuid(),
  version_number: z.number().int(),
  status: z.enum(['draft', 'ready_for_signature', 'signed', 'filed', 'registered', 'superseded']),
  framework: z.string(),
  content_hash: z.string().describe('SHA-256 of the frozen content (signature dates excluded).'),
  taxonomy_version: z.string().nullable(),
  entry_point: z.string().nullable(),
  finalized_at: z.string().nullable(),
  created_at: z.string(),
})

function versionOut(row: AnnualReportVersionSummary) {
  return {
    annual_report_version_id: row.id,
    version_number: row.version_number,
    status: row.status,
    framework: row.framework,
    content_hash: row.content_hash,
    taxonomy_version: row.taxonomy_version ?? null,
    entry_point: row.entry_point ?? null,
    finalized_at: row.finalized_at ?? null,
    created_at: row.created_at,
  }
}

const SignatureOut = z.object({
  signature_id: z.string().uuid(),
  fiscal_period_id: z.string().uuid(),
  annual_report_version_id: z.string().uuid().nullable().describe('Null while the slot is on the unbound roster.'),
  role: z.string(),
  signer_name: z.string(),
  status: z.enum(['pending', 'signed', 'declined']),
  signed_at: z.string().nullable(),
  signing_method: z.enum(['paper_original', 'advanced_e_signature', 'bankid', 'bolagsverket']).nullable(),
  evidence_reference: z.string().nullable(),
  evidence_recorded_at: z.string().nullable(),
  created_at: z.string(),
})

function signatureOut(row: SignatureRequest) {
  return {
    signature_id: row.id,
    fiscal_period_id: row.fiscal_period_id,
    annual_report_version_id: row.annual_report_version_id ?? null,
    role: row.role,
    signer_name: row.signer_name,
    status: row.status,
    signed_at: row.signed_at ?? null,
    signing_method: row.signing_method ?? null,
    evidence_reference: row.evidence_reference ?? null,
    evidence_recorded_at: row.evidence_recorded_at ?? null,
    created_at: row.created_at,
  }
}

/** Map a successful outcome's data; failures and previews pass through. */
function mapped<A, B>(outcome: OperationOutcome<A>, map: (data: A) => B): OperationOutcome<B> {
  if (!outcome.ok || outcome.dryRun) return outcome
  return { ...outcome, data: map(outcome.data) }
}

const SIGNATURE_EXAMPLE = {
  signature_id: '5b1c…',
  fiscal_period_id: '7c2b…',
  annual_report_version_id: null,
  role: 'Styrelseledamot',
  signer_name: 'Anna Andersson',
  status: 'pending',
  signed_at: null,
  signing_method: null,
  evidence_reference: null,
  evidence_recorded_at: null,
  created_at: '2027-03-02T09:00:00Z',
}

// ─────────────────────────────────────────────────────────────────
// Narrative
// ─────────────────────────────────────────────────────────────────

export const arsredovisningUpdateNarrative = defineOperation({
  id: 'arsredovisning.update-narrative',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Edit the årsredovisning texts: förvaltningsberättelse, resultatdisposition, disclosure notes and own note texts.',
    description:
      'Saves the narrative overrides for a räkenskapsår\'s årsredovisning, as the dashboard\'s text step does. Only the fields sent change; null clears a field back to the generated text. Covers the förvaltningsberättelse (description, important_events), the resultatdisposition text and proposed_dividend, the årsstämma date and decision, the ÅRL 5 kap. disclosures (long-term debt, ställda säkerheter, eventualförpliktelser), koncernförhållanden, a manual medelantal anställda, own note texts (note_overrides by note key), the K3 kassaflödesanalys omission, the K3 disclosure answers (disclosure_answers by requirement id: {applies, text, choice, confirmed, amounts}; read the open ones from the validation issues and the k3_disclosures of the report; amounts holds kronor by the key of each amount the requirement lists there; a requirement marked voluntary prints nothing until applies is true; the text of fb.eget_kapital is an optional comment printed under the equity specification), the kind of each equity verifikat the ledger cannot classify (equity_movement_overrides by journal_entry_id; on a K3 årsredovisning also tackning_forlust for a transfer the report lists in equity_specification.current.loss_cover_transfers, which otherwise reads as booked; a K3 year refuses a kind its eget kapital matrix cannot show, with a warning) and whether the K3 equity specification is its own statement (equity_statement_separate). note_overrides, disclosure_answers and equity_movement_overrides merge: only the keys sent change and null removes one. For a K2 or a K3 årsredovisning, fixed_asset_note_rows states the few rows of the anläggningstillgångar note that neither the anläggningsregister nor the ledger can tell apart, per balance sheet post and in whole kronor: omräkningsdifferenser (cost.omrakningsdifferenser, depreciation.omrakningsdifferenser) and where a nedskrivning booked on the post\'s write-down accounts outside the register came from or went (impairment.fusion, impairment.forsaljningar, impairment.omklassificeringar, impairment.omrakningsdifferenser); in a K3 year also the uppskrivningar of a post (revaluation.*). The rest of the note is derived: each asset in the register says how it was acquired (acquisition_type on the asset), which puts it on the Inköp, Rörelseförvärv, Fusion or Omklassificeringar row. The rows merge one by one: a row sent replaces that row, null removes a row, a post or all of them. For a K3 årsredovisning whose comparison year came in as an SIE balance file (#IB, #UB and #RES, no verifikat), previous_year_equity_movements states the movements of that year\'s equity the file cannot show, per equity post (the concept, for example BalanseratResultat) and kind (utdelning, aktieagartillskott, nyemission, fondemission, ...), in whole kronor, an increase of the post positive. The year\'s result and the disposition of last year\'s result are read from the file; equity_specification.previous.balance_file.posts lists each post with what the file does not show of its change: unexplained_exact to the öre, and unexplained in whole kronor, which prints as Övriga förändringar until the post\'s stated rows sum to within less than a krona of unexplained_exact (the öre left are rounding, so less than a krona needs no rows). They merge row by row like fixed_asset_note_rows. For a K2 årsredovisning whose comparison year is closed but whose books are not what its adopted årsredovisning printed (a ledger changed after the report was adopted), comparison_figures states the comparison column post by post in place of the books: keys are the K2 concepts the report preview lists under comparison_figures.posts (with the books\' figure beside each), values whole kronor as the report prints them (a cost negative); every sum is computed, completeness blocks a stated column that does not balance or whose Årets resultat differs between the statements, and it merges post by post (null removes a post, null for the field removes them all). Refused with 400 for a K3 year (details.rule k2_only), without a comparison year (no_comparison_year), for a comparison year still open (comparison_year_open) and for a concept that is no post (unknown_post, details.allowed lists the posts). For a K2 or a K3 årsredovisning, flerarsoversikt_years states the earlier years of the flerårsöversikt that are not in the books, at most the two before the comparison year, the newest missing one first. Each is keyed by the last day of the räkenskapsår and gives its first day (period_start), net_revenue, result_after_financial and, for K3, balance_sheet_total in whole kronor, and soliditet_pct in percent, all as that year\'s own adopted årsredovisning shows them. It merges year by year (null removes a year, null for the field removes them all). A save clears the narrative confirmation in the compliance profile. Allowed after the period is closed; refused once a Bolagsverket submission is registrerad. Idempotent. Dry-runnable.',
    useWhen: 'Writing or correcting the texts of the årsredovisning before a version is frozen for signing.',
    doNotUseFor:
      'The compliance profile answers (PATCH .../arsredovisning/compliance), the figures (they come from the books, apart from a K2 comparison column stated as comparison_figures and earlier years of the flerårsöversikt stated as flerarsoversikt_years), or freezing the document (POST .../arsredovisning/versions).',
    pitfalls: [
      'A version already frozen keeps its text: freeze a new version after editing.',
      'flerarsoversikt_years: a year with figures in the books is never stated, nor is the comparison year, which comes into Accounted with an amount for every post (ÅRL 3 kap. 5 §). Refused with 400 without a year before the report\'s own (details.rule no_previous_year), for a year that is not the next one missing (not_the_missing_year, where details.expected gives the dates of the one that is; no_year_missing when none is), for dates a räkenskapsår cannot have (exceeds_18_months, start_not_first_of_month, overlaps_recorded_year) and for a K3 year without its balansomslutning (balance_sheet_total_missing). The MCP tool gnubok_preview_arsredovisning lists the years that can be stated beforehand, under overview_years.missing. A räkenskapsår of another length than twelve months is stated with its own dates.',
      'agm_disposition_outcome alternative_decision needs agm_disposition_decision text (400 VALIDATION_ERROR).',
      'parent_company_org_number is an organisationsnummer or a foreign registration id; a personnummer is refused.',
      'Registered at Bolagsverket: 409 ARSREDOVISNING_REGISTERED.',
      'Saving clears narrative_confirmed: confirm again with PATCH .../compliance {"narrative_confirmed": true}.',
      'A disclosure_answers key must be a requirement id of the K3 disclosure matrix (for example not.handelser_efter_balansdagen); an unknown id is 400 VALIDATION_ERROR.',
      'A K2 year reads two disclosure answers. not.lan_ledande (lån till ledande befattningshavare, ÅRL 5 kap. 18 §): its text prints as its own note when applies is true; applies true without text is an error that keeps the document from being frozen. not.uppskrivningsfond (ÅRL 5 kap. 11 §): asked for when the uppskrivningsfond (2085) changed during the year, as the error AR-NOTE-REVALUATION-RESERVE says, and the document cannot be frozen without its text; the note itself prints the amounts of the fund from the books. A K2 year does not use the other disclosure_answers.',
      'A K2 year takes no note of its own. The only note text it lets you rewrite is note 1, note_overrides.redovisningsprinciper_k2, which must still name årsredovisningslagen and BFNAR 2016:10 (error AR-NOTE-PRINCIPLES-FRAMEWORK otherwise); it is not read for a year that switched from K3 to K2, whose note 1 states the reasons. The K3 keys print nowhere in a K2 year. Ställda säkerheter and eventualförpliktelser print as notes only when there is a text to state. What a K2 note cannot hold goes in the förvaltningsberättelse: description or important_events.',
      'fixed_asset_note_rows: amounts are positive as the taxonomy names the row, so an omräkningsdifferens that lowers anskaffningsvärden is negative and one that lowers accumulated avskrivningar or nedskrivningar is positive. Every stated row must be booked: an impairment.* row is taken out of what the post\'s write-down accounts moved beyond the register, an omräkningsdifferens is what its anskaffnings- or avskrivningskonton moved beyond it. Each post with stated rows must tie to its books at the end of the year and at its start, or the document cannot be frozen. Anskaffningsvärden and avskrivningar that came by rörelseförvärv, fusion or omklassificering are not stated: set acquisition_type on the asset. The post BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten (1010-1019) exists only in a K3 year: stated on it for a K2 year, 400 VALIDATION_ERROR.',
      'fixed_asset_note_rows revaluation.* rows (uppskrivningar) are for a K3 year only, 400 VALIDATION_ERROR for a K2 year, and not for Goodwill. Positive amounts: revaluation.arets raises the uppskrivningar; revaluation.avskrivningar, revaluation.nedskrivningar and revaluation.forsaljningar lower them; revaluation.fusion, revaluation.omklassificeringar and revaluation.omrakningsdifferenser raise them, or lower them when negative. They must be booked on the post\'s own accounts, not on its write-down accounts. They carry into the later years\' opening balances; revaluation.ingaende states, once, uppskrivningar at the start of the year that no earlier year states.',
      'fixed_asset_note_rows omräkningsdifferenser carry forward: the amount stays in the post\'s opening balances every later year, because it is still on the post\'s accounts and the register does not hold it. When the asset is sold or scrapped, state the opposite amount that year to take it out. In a K3 year, one stated on KoncessionerPatentLicenserVarumarkenLiknandeRattigheter in a K2 year covers 1010-1019 too, which K3 reports as BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: it lands on the K3 post of the register\'s assets on those accounts that year when they were all on one of the two posts; when they were not, state on BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten the part on 1010-1019 of all K2 years\' rows on koncessioner together as k2.cost.omrakningsdifferenser and k2.depreciation.omrakningsdifferenser, positive as on the K2 rows; the part can exceed their total, or have the other sign, when the other koncessioner accounts moved the other way. Each row stands on its own: stated, it replaces the register\'s placement of its amounts for every K2 year, so it includes what the register placed, and the rest stays on koncessioner. A nonzero row when no K2 year stated an omräkningsdifferens on KoncessionerPatentLicenserVarumarkenLiknandeRattigheter blocks the document. A row that splits the amounts wrong blocks through each post\'s tie to its books or, when both posts still tie on value, gets a warning that gives the post\'s opening anskaffningsvärden, avskrivningar and nedskrivningar against the books. A row holds for the later years until a later year states it; 0 is a statement, and null removes the year\'s row so an earlier one holds again. Rows stored on BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten for a year now reported under K2 are not read.',
      'previous_year_equity_movements: send every row of a post in one save. Each post sent must, once merged, have no rows left or rows whose sum is less than a krona from its unexplained_exact in equity_specification.previous.balance_file.posts (0 for a post not listed there), or the save is 400 VALIDATION_ERROR with details.rule does_not_tie. Refused with 400 for a K2 year (details.rule k3_only), for a comparison year not read from a balance file (not_balance_file) and for a decrease in a row K3\'s eget kapital matrix takes increases only in (matrix_refuses). The comparison year prints only when the specification is its own statement (equity_statement_separate).',
    ],
    example: {
      request: { description: 'Bolaget bedriver konsultverksamhet inom IT.', agm_date: '2027-05-20' },
      response: {
        data: {
          narrative_id: '1f0e…',
          fiscal_period_id: '7c2b…',
          description: 'Bolaget bedriver konsultverksamhet inom IT.',
          agm_date: '2027-05-20',
          updated_at: '2027-03-02T09:00:00Z',
        },
        meta: META,
      },
    },
  },
  input: z
    .object({ fiscal_period_id: FISCAL_PERIOD_ID, ...narrativeShape })
    .strict()
    .superRefine((value, ctx) => {
      narrativeRule(value, ctx)
      if (!hasField(['fiscal_period_id'])(value)) {
        ctx.addIssue({ code: 'custom', path: [], message: 'Send at least one field to update.' })
      }
    }),
  output: NarrativeOut,
  errorCodes: ['PERIOD_NOT_FOUND', 'ARSREDOVISNING_REGISTERED', 'CONFLICT'],
  http: { method: 'POST', path: `${BASE}/narrative`, pathParams: { id: 'fiscal_period_id' } },
  mcp: {
    name: 'gnubok_update_arsredovisning_narrative',
    title: 'Update Annual Report Narrative',
    description:
      'Stage an edit of the årsredovisning texts: förvaltningsberättelse, resultatdisposition, AGM decision, disclosures, K3 note texts and answers. Only sent fields change. K2: notes cannot be added or rewritten; what a note cannot hold goes in description or important_events.',
    keywords: ['förvaltningsberättelse', 'årsredovisning text', 'resultatdisposition', 'flerårsöversikt', 'noter', 'årsstämma', 'ställda säkerheter', 'eventualförpliktelser'],
    stage: { pendingType: 'update_arsredovisning_narrative', title: () => stagedTitle('update_arsredovisning_narrative')`Ändra årsredovisningens texter` },
  },
  run: async (ctx, { fiscal_period_id, ...input }, { dryRun }) =>
    mapped(
      await (await workflow()).updateArsredovisningNarrative(ctx, fiscal_period_id, input, { dryRun }),
      narrativeOut,
    ),
})

// ─────────────────────────────────────────────────────────────────
// Compliance profile
// ─────────────────────────────────────────────────────────────────

export const arsredovisningUpdateCompliance = defineOperation({
  id: 'arsredovisning.update-compliance',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Answer the årsredovisning compliance questions and record the confirmations.',
    description:
      'Sparse update of the compliance profile the ÅRL, K2 and K3 checks read: publikt bolag, likvidation, listed securities, moderföretag and group size, foreign branch, crypto, share-based payments, convertibles, building revenue share, deferred tax, the K3 scope questions (previous_year_framework: the framework of the previous årsredovisning, none for the first one; has_other_temporary_differences), reporting currency, revisionsberättelse, dividend prudence. narrative_confirmed, k2_assessment_confirmed and signer_roster_confirmed record (true) or withdraw (false) the user\'s confirmations with a timestamp. Answers the recomputed eligibility, validation and capabilities. Idempotent. Dry-runnable.',
    useWhen: 'The validation (gnubok_validate_arsredovisning) reports an unanswered compliance question or a missing confirmation.',
    doNotUseFor: 'The document texts (POST .../arsredovisning/narrative) or the signer roster itself (POST .../arsredovisning/signatures).',
    pitfalls: [
      'An unanswered question is null, never false: false is a legal assertion that the condition does not apply.',
      'signer_roster_confirmed asserts the roster matches the board and VD registered at Bolagsverket; any later roster change clears it.',
      'is_parent_company false also clears parent_group_size and prepares_consolidated_accounts.',
      'Send at least one field (400 VALIDATION_ERROR otherwise).',
    ],
    example: {
      request: { is_public_limited_company: false, k2_assessment_confirmed: true },
      response: {
        data: {
          profile: { annual_report_profile_id: '9d3a…', is_public_limited_company: false },
          validation: { stage: 'draft', ok: true, error_count: 0, warning_count: 1, issues: [] },
          report_summary: { proposed_dividend: 0, distributable_equity: 412000 },
        },
        meta: META,
      },
    },
  },
  input: z
    .object({ fiscal_period_id: FISCAL_PERIOD_ID, ...complianceShape })
    .strict()
    .refine(hasField(['fiscal_period_id']), { message: 'Send at least one field to update.' }),
  output: ComplianceOut,
  errorCodes: ['PERIOD_NOT_FOUND'],
  http: { method: 'PATCH', path: `${BASE}/compliance`, pathParams: { id: 'fiscal_period_id' } },
  mcp: {
    name: 'gnubok_update_arsredovisning_compliance',
    title: 'Update Annual Report Compliance Answers',
    description:
      'Stage answers to the årsredovisning compliance questions (publikt bolag, moderföretag, revisionsberättelse, ...) or the narrative, K2-assessment and signer-roster confirmations. Unanswered stays null; false asserts the condition does not apply.',
    keywords: ['årsredovisning', 'k2', 'k3', 'bekräfta', 'undertecknare', 'revisionsberättelse', 'moderföretag'],
    stage: { pendingType: 'update_arsredovisning_compliance', title: () => stagedTitle('update_arsredovisning_compliance')`Ändra årsredovisningens kontrollfrågor` },
  },
  run: async (ctx, { fiscal_period_id, ...input }, { dryRun }) =>
    mapped(
      await (await workflow()).updateArsredovisningCompliance(ctx, fiscal_period_id, input, { dryRun }),
      complianceOut,
    ),
})

// ─────────────────────────────────────────────────────────────────
// Versions
// ─────────────────────────────────────────────────────────────────

export const arsredovisningCreateVersion = defineOperation({
  id: 'arsredovisning.create-version',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Freeze an immutable årsredovisning version: a draft snapshot, or the version that gets signed.',
    description:
      'Builds the årsredovisning from a complete read of the books (refused while an SIE import is unfinished) and stores it as an immutable version with its content hash. action snapshot stores a draft; action finalize requires every signing-stage check to pass, marks the version ready_for_signature, supersedes every earlier ready or signed version and binds the signer roster to it. certificate_signer names who signs the fastställelseintyg. expected_content_hash (from a dry run) makes the call refuse when the content has changed since. Answers 201 with the version. Idempotent. Dry-runnable: the dry run answers the content hash and the validation counts.',
    useWhen: 'The texts, compliance answers and signer roster are done and the document is to be signed (finalize), or a checkpoint of the draft is wanted (snapshot).',
    doNotUseFor:
      'Filing with Bolagsverket (gnubok_file_arsredovisning, approved by the styrelseledamot or VD who signs the fastställelseintyg), recording signatures (PATCH .../signatures/{signatureId}) or reading the document (GET .../arsredovisning/pdf).',
    pitfalls: [
      'Statements that do not tie, or (finalize) any signing-stage error, answer 409 ARSREDOVISNING_INCOMPLETE with the validation in details: run gnubok_validate_arsredovisning with stage signing first.',
      'finalize needs a confirmed signer roster (PATCH .../compliance {"signer_roster_confirmed": true}) and at least one signer.',
      'Content changed since the hash you pass: 409 ARSREDOVISNING_CONTENT_CHANGED; dry-run again and review.',
      'A new finalize supersedes every earlier ready_for_signature or signed version; signatures recorded on them do not carry over.',
      'Refused while an SIE import is unfinished: complete or undo it first.',
      'finalize of unchanged content answers the version out for signature (or signed) again. Content the same as an earlier version that was superseded or replaced answers 409 ARSREDOVISNING_CONTENT_MATCHES_EARLIER_VERSION and locks nothing: the confirmation times are part of the content, so confirm the signer roster again (PATCH .../compliance {"signer_roster_confirmed": true}), then finalize.',
      'Content the same as a version filed or registered at Bolagsverket answers 409 ARSREDOVISNING_CONTENT_ALREADY_FILED and locks nothing: that version (details.version_number) is the one at Bolagsverket, and no new version is needed.',
    ],
    example: {
      request: { action: 'finalize', certificate_signer: { first_name: 'Anna', last_name: 'Andersson', role: 'Styrelseledamot' } },
      response: {
        data: {
          annual_report_version_id: '4e7d…',
          version_number: 2,
          status: 'ready_for_signature',
          framework: 'k2',
          content_hash: '9f86d081…',
          taxonomy_version: '2024-09-12',
          entry_point: 'k2-ab-risbs-2024-09-12',
          finalized_at: '2027-03-02T09:00:00Z',
          created_at: '2027-03-02T09:00:00Z',
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      fiscal_period_id: FISCAL_PERIOD_ID,
      ...versionShape,
      expected_content_hash: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
        .describe('The content_hash a dry run answered; the version is refused when the content no longer matches.'),
    })
    .strict(),
  output: VersionOut,
  errorCodes: [
    'PERIOD_NOT_FOUND',
    'ARSREDOVISNING_INCOMPLETE',
    'ARSREDOVISNING_CONTENT_CHANGED',
    'ARSREDOVISNING_CONTENT_MATCHES_EARLIER_VERSION',
    'ARSREDOVISNING_CONTENT_ALREADY_FILED',
    'ARSREDOVISNING_VERSION_NOT_SIGNABLE',
    'CONFLICT',
  ],
  http: { method: 'POST', path: `${BASE}/versions`, pathParams: { id: 'fiscal_period_id' } },
  mcp: {
    name: 'gnubok_create_arsredovisning_version',
    title: 'Create Annual Report Version',
    description:
      'Stage freezing an immutable årsredovisning version: snapshot (draft) or finalize (ready for signing; needs every signing check green and a confirmed signer roster). Approval freezes exactly the content hash the preview shows.',
    keywords: ['årsredovisning', 'lås version', 'färdigställ', 'för underskrift', 'fastställelseintyg', 'version'],
    stage: {
      pendingType: 'create_arsredovisning_version',
      title: (input) =>
        input.action === 'finalize' ? stagedTitle('create_arsredovisning_version_finalize')`Lås årsredovisningen för underskrift` : stagedTitle('create_arsredovisning_version')`Spara en version av årsredovisningen`,
      // The approver approves the content the preview hashed: a commit after
      // the books or texts changed is refused instead of freezing unseen content.
      pinParams: (input, preview) => ({
        ...input,
        expected_content_hash: input.expected_content_hash ?? preview.content_hash,
      }),
    },
  },
  run: async (ctx, { fiscal_period_id, expected_content_hash, ...input }, { dryRun }) =>
    mapped(
      await (await workflow()).createArsredovisningVersion(ctx, fiscal_period_id, input, {
        dryRun,
        expectedContentHash: expected_content_hash,
      }),
      versionOut,
    ),
})

// ─────────────────────────────────────────────────────────────────
// Signer roster and signatures
// ─────────────────────────────────────────────────────────────────

export const arsredovisningListSignatories = defineOperation({
  id: 'arsredovisning.list-signatories',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'The årsredovisning signer roster and its signatures.',
    description:
      'The signer roster of the räkenskapsår, which is the list the next finalize binds: the unbound pending slots when the roster has changed since the last lock (they hold everyone, also the signers the locked version had), otherwise the slots bound to the latest version with their status, signing date, method and evidence reference. The signature_id values are what PATCH and DELETE .../signatures/{signatureId} take; the first roster change after a lock, and finalizing a version, give the slots new ids. Read-only.',
    useWhen: 'Before adding a signer (avoid duplicates) or to find the slot to record a signature on after a version is finalized.',
    doNotUseFor: 'The report content (gnubok_preview_arsredovisning) or the version list (gnubok_list_arsredovisning_versions).',
    pitfalls: ['Declined slots are listed too; they do not appear in the document.'],
    example: { response: { data: { signatures: [SIGNATURE_EXAMPLE] }, meta: META } },
  },
  input: z.object({ fiscal_period_id: FISCAL_PERIOD_ID }),
  output: z.object({ signatures: z.array(SignatureOut) }),
  errorCodes: ['PERIOD_NOT_FOUND'],
  http: { method: 'GET', path: `${BASE}/signatures`, pathParams: { id: 'fiscal_period_id' } },
  mcp: {
    name: 'gnubok_list_arsredovisning_signatories',
    title: 'List Årsredovisning Signatories',
    description:
      'The årsredovisning signer roster for a fiscal period: each slot with role, name, status, signing date and method. Call before gnubok_add_arsredovisning_signature (avoid duplicates) and to see who has not signed. Declined slots are listed too.',
    keywords: ['underskrifter årsredovisning', 'vem ska skriva under', 'undertecknare', 'styrelsens underskrifter', 'signaturer årsredovisning'],
  },
  run: async (ctx, { fiscal_period_id }) =>
    mapped(await (await workflow()).listArsredovisningSignatories(ctx, fiscal_period_id), (rows) => ({
      signatures: rows.map(signatureOut),
    })),
})

export const arsredovisningAddSignatory = defineOperation({
  id: 'arsredovisning.add-signatory',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Add a board member or the VD to the årsredovisning signer roster.',
    description:
      'Adds a pending signer slot (role and name) to the roster for the räkenskapsår. ÅRL 2 kap. 7 § requires every ordinarie styrelseledamot and the VD, if any, to sign. This records who is to sign; it signs nothing and involves no BankID. After a version has been locked, the first add starts the roster from the locked one, so the next finalize binds the locked version\'s signers and the one added. Any roster change clears the signer roster confirmation. Answers 201 with the slot. Idempotent. Dry-runnable.',
    useWhen: 'Setting up who signs, before finalizing a version (POST .../arsredovisning/versions action finalize).',
    doNotUseFor: 'Recording that someone signed (PATCH .../signatures/{signatureId}) or filing with Bolagsverket.',
    pitfalls: [
      'A role and name already on the roster (GET .../signatures: the unbound slots, or the slots of the last locked version while nothing has changed since) answers 409 ARSREDOVISNING_SIGNER_ALREADY_EXISTS.',
      'A signer added after a version was locked is bound by the next finalize, never by the version already locked: confirm the roster and finalize again.',
      'An add that leaves the whole roster equal to the locked one, role and name to the letter (the one signer removed after the lock is added back, and nothing else changed), puts the period back on the locked version: the unbound slots are dropped, and the answer is 200 with that person\'s slot on the locked version. Any other add answers 201.',
      'signer_name is the first and last name as registered at Bolagsverket; a single word or a personnummer is refused (400).',
      'Confirm the roster afterwards: PATCH .../compliance {"signer_roster_confirmed": true}.',
    ],
    example: {
      request: { role: 'Styrelseledamot', signer_name: 'Anna Andersson' },
      response: { data: SIGNATURE_EXAMPLE, meta: META },
    },
  },
  input: z.object({ fiscal_period_id: FISCAL_PERIOD_ID, ...signatoryShape }),
  output: SignatureOut,
  errorCodes: ['PERIOD_NOT_FOUND', 'ARSREDOVISNING_SIGNER_ALREADY_EXISTS'],
  http: { method: 'POST', path: `${BASE}/signatures`, pathParams: { id: 'fiscal_period_id' } },
  mcp: {
    name: 'gnubok_add_arsredovisning_signature',
    title: 'Add Annual Report Signer',
    description:
      'Stage adding a styrelseledamot, styrelseordförande or VD to the årsredovisning signer roster (who is to sign). Signs nothing, no BankID. Names only, never a personnummer. Clears the roster confirmation.',
    keywords: ['underskrift', 'undertecknare', 'styrelseledamot', 'vd', 'årsredovisning', 'skriva under'],
    stage: {
      pendingType: 'add_arsredovisning_signature',
      title: (input) => stagedTitle('add_arsredovisning_signature')`Lägg till undertecknare: ${String(input.signer_name)} (${String(input.role)})`,
    },
  },
  run: async (ctx, { fiscal_period_id, ...input }, { dryRun }) =>
    mapped(await (await workflow()).addArsredovisningSignatory(ctx, fiscal_period_id, input, { dryRun }), signatureOut),
})

const SIGNED_FIELDS = ['annual_report_version_id', 'signing_method', 'evidence_reference', 'signed_at'] as const

export const arsredovisningRecordSignature = defineOperation({
  id: 'arsredovisning.record-signature',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Record that a signer signed the frozen årsredovisning version, or declined.',
    description:
      'status signed records the evidence of a signature made outside the product (a paper original or an advanced e-signature): the ready_for_signature version it is for, the method, where the original is kept (evidence_reference) and the signing time. status declined marks the slot declined. Only a pending slot of this period that a version has bound transitions, once. ÅRL requires each signer to date their signature; the date must fall between the version\'s finalization and today. Idempotent. Dry-runnable.',
    useWhen: 'The board has signed the printed or e-signed document and the signatures are to be registered.',
    doNotUseFor: 'Adding signers (POST .../signatures), filing with Bolagsverket, or BankID signing in Accounted (POST .../versions/{versionId}/signing-request).',
    pitfalls: [
      'A version that is not ready_for_signature answers 409 ARSREDOVISNING_VERSION_NOT_SIGNABLE.',
      'A slot already signed or declined, bound to another version, or of another period answers 409 SIGNATURE_INVALID_TRANSITION.',
      'A slot no version has bound (the roster changed after the last lock, or nothing is locked yet) answers 409 ARSREDOVISNING_SIGNER_ROSTER_CHANGED, for signed and declined alike: it is on the roster of the next finalize. Finalize a new version and record the signatures on its slots. To take someone off the roster, remove them (DELETE .../signatures/{signatureId}).',
      'A signed_at before finalization or in the future answers 400 ARSREDOVISNING_SIGNATURE_DATE_INVALID.',
      'evidence_reference is archive:<ref>, document:<id> or receipt:<ref>, not free text.',
      'Recorded signatures cannot be undone: finalize a new version instead.',
      'signing_method bankid answers 422 SIGNING_METHOD_RESERVED: it is set only when the board signs with BankID in Accounted. A BankID signature made in another service is advanced_e_signature.',
      'A slot covered by an open or partly signed BankID signing request answers 409 ARSREDOVISNING_SIGNING_TRACK_MIXED: a version is signed one way.',
      'A board slot is recorded in the medium the version\'s other board slots were signed in: paper_original next to paper_original, advanced_e_signature next to advanced_e_signature. The other medium answers 409 ARSREDOVISNING_BOARD_MEDIUM_MIXED: an årsredovisning is either on paper or electronic (ÅRL 2 kap. 5 och 7 §§).',
      "A revisor's slot (the revisorspåteckning) is recorded only after every board slot of the version is signed (409 ARSREDOVISNING_PATECKNING_BEFORE_BOARD), in the board's medium: advanced_e_signature when the board signed electronically, paper_original when it signed on paper (409 ARSREDOVISNING_PATECKNING_MEDIUM_MIXED), and once the profile's auditor_opinion is answered (409 ARSREDOVISNING_PATECKNING_OPINION_MISSING). The opinion and auditor_firm_name are frozen on the slot as it is signed.",
      'A version that a version locked later replaces answers 409 ARSREDOVISNING_VERSION_REPLACED: record the signature on the version in details.replaced_by_version_id.',
    ],
    example: {
      request: {
        status: 'signed',
        annual_report_version_id: '4e7d…',
        signing_method: 'paper_original',
        evidence_reference: 'archive:AR-2026-1',
        signed_at: '2027-03-05T10:00:00Z',
      },
      response: {
        data: { ...SIGNATURE_EXAMPLE, annual_report_version_id: '4e7d…', status: 'signed', signed_at: '2027-03-05T10:00:00Z', signing_method: 'paper_original', evidence_reference: 'archive:AR-2026-1' },
        meta: META,
      },
    },
  },
  input: z
    .object({
      fiscal_period_id: FISCAL_PERIOD_ID,
      signature_id: SIGNATURE_ID,
      status: z.enum(['signed', 'declined']),
      annual_report_version_id: z.string().uuid().optional().describe('Required for signed: the ready_for_signature version.'),
      signing_method: z.enum(['paper_original', 'advanced_e_signature', 'bankid']).optional().describe('Required for signed.'),
      evidence_reference: z.string().optional().describe('Required for signed: archive:<ref>, document:<id> or receipt:<ref>.'),
      signed_at: z.string().datetime().optional().describe('signed only: ISO timestamp, defaults to now.'),
    })
    .strict()
    .superRefine((value, ctx) => {
      // One rule set for both doors: the dashboard's signed contract.
      if (value.status === 'signed') {
        const parsed = SignatureSignedSchema.safeParse({
          status: 'signed',
          ...Object.fromEntries(SIGNED_FIELDS.filter((key) => value[key] !== undefined).map((key) => [key, value[key]])),
        })
        for (const issue of parsed.success ? [] : parsed.error.issues) {
          ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
        }
      } else {
        for (const key of SIGNED_FIELDS) {
          if (value[key] !== undefined) ctx.addIssue({ code: 'custom', path: [key], message: 'Only for status signed.' })
        }
      }
    }),
  output: SignatureOut,
  errorCodes: [
    'ARSREDOVISNING_VERSION_NOT_SIGNABLE',
    'SIGNATURE_INVALID_TRANSITION',
    'ARSREDOVISNING_SIGNER_ROSTER_CHANGED',
    'ARSREDOVISNING_SIGNATURE_DATE_INVALID',
    'SIGNING_METHOD_RESERVED',
    'ARSREDOVISNING_SIGNING_TRACK_MIXED',
    'ARSREDOVISNING_BOARD_MEDIUM_MIXED',
    'ARSREDOVISNING_PATECKNING_BEFORE_BOARD',
    'ARSREDOVISNING_PATECKNING_MEDIUM_MIXED',
    'ARSREDOVISNING_PATECKNING_OPINION_MISSING',
    'ARSREDOVISNING_VERSION_REPLACED',
  ],
  http: {
    method: 'PATCH',
    path: `${BASE}/signatures/:signatureId`,
    pathParams: { id: 'fiscal_period_id', signatureId: 'signature_id' },
  },
  // An omitted signed_at defaults to the moment of the call, on the dry run
  // and again on the commit; one the caller sent is pinned through the input.
  volatilePreviewKeys: ['signed_at'],
  run: async (ctx, { fiscal_period_id, signature_id, ...body }, { dryRun }) => {
    const transition =
      body.status === 'signed'
        ? {
            status: 'signed' as const,
            annual_report_version_id: body.annual_report_version_id!,
            signing_method: body.signing_method!,
            evidence_reference: body.evidence_reference!.trim(),
            ...(body.signed_at ? { signed_at: body.signed_at } : {}),
          }
        : { status: 'declined' as const }
    return mapped(
      await (await workflow()).recordArsredovisningSignature(ctx, fiscal_period_id, signature_id, transition, { dryRun }),
      signatureOut,
    )
  },
})

const BoardSignerIn = z
  .object({
    signature_id: SIGNATURE_ID,
    email: z.string().trim().email().max(254).nullish().describe('Where the board member gets their link. Without one, the answer carries the link for you to hand over.'),
    user_id: z.string().uuid().nullish().describe('The board member is a member of the company: they can sign in the app, locked to their own BankID.'),
  })
  .strict()

export const arsredovisningRequestSignatures = defineOperation({
  id: 'arsredovisning.request-signatures',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Send a locked årsredovisning version to the board for BankID signing: one link per signer slot.',
    description:
      'For a ready_for_signature version. Renders the copy the board signs (no dates or lines to fill in: each date is in the BankID signature), archives it and creates a signing request with one signer per pending slot, mailed when an email is given. ' +
      'Each BankID signature fills its slot (signing_method bankid, the signing time); when the last one lands the version is signed and can be filed. The signer\'s BankID name must match the slot\'s name, or the signature is refused (Bolagsverket checks the names). ' +
      'Read progress with GET /signing-requests/{id}. The fastställelseintyg is signed at Bolagsverket after the årsstämma, not here. Dry-runnable.',
    useWhen: 'The årsredovisning is locked and every board member and the VD can sign with Swedish BankID.',
    doNotUseFor: 'A board where someone lacks Swedish BankID (sign elsewhere and record each signature with PATCH .../signatures/{signatureId}), or the fastställelseintyg.',
    pitfalls: [
      'Every pending slot gets a signer; list them with GET .../signatures. A slot you leave out is still included, without an email.',
      'ARSREDOVISNING_SIGNING_TRACK_MIXED: a slot already has a signature recorded by hand; this version is signed that way.',
      'SIGNING_REQUEST_ALREADY_OPEN: the version already waits in another request (details.signing_request_id).',
      'A name in the roster that differs from the signer\'s BankID name is refused at signing (SIGNING_NAME_MISMATCH): fix the name and lock a new version.',
      'Locking a new version cancels this request; signatures already made stay on the old version.',
      'SIGNING_CAPABILITY_BLOCKED: signing is part of the paid plan and the trial; the company has neither.',
      'A version that a version locked later replaces answers 409 ARSREDOVISNING_VERSION_REPLACED: send the version in details.replaced_by_version_id.',
    ],
    example: {
      request: { signers: [{ signature_id: '7c1a…', email: 'anna@example.se' }] },
      response: {
        data: {
          signing_request_id: '8e1d…',
          status: 'open',
          title: 'Årsredovisning för räkenskapsåret 2026-01-01 till 2026-12-31',
          document_id: '4f1c…',
          document_sha256: '9b2e…',
          expires_at: '2027-03-19T09:00:00.000Z',
          signers: [{ signer_id: '2c7b…', position: 1, name: 'Anna Svensson', email: 'anna@example.se', annual_report_signature_id: '7c1a…', lock: 'none', email_sent: true, url: null }],
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      fiscal_period_id: FISCAL_PERIOD_ID,
      version_id: z.string().uuid().describe('The ready_for_signature version (annual_report_version_id).'),
      signers: z.array(BoardSignerIn).max(20).describe('Per slot: where its link goes. Slots not listed are included without an email.'),
      message: z.string().max(1000).nullish().describe('A message to the board, shown in the mail and on the page.'),
      expires_in_days: z.number().int().min(1).max(90).nullish().describe('How long the links work. Default 14.'),
      send_email: z.boolean().optional().describe('Mail each signer with an email (default true).'),
    })
    .strict(),
  output: SigningRequestCreatedOut,
  errorCodes: [
    'SIGNING_UNAVAILABLE',
    'SIGNING_CAPABILITY_BLOCKED',
    'ARSREDOVISNING_VERSION_NOT_SIGNABLE',
    'ARSREDOVISNING_SIGNING_TRACK_MIXED',
    'SIGNING_REQUEST_ALREADY_OPEN',
    'SIGNING_SIGNERS_INVALID',
    'PERIOD_NOT_FOUND',
    'NOT_FOUND',
    'ARSREDOVISNING_VERSION_REPLACED',
  ],
  http: {
    method: 'POST',
    path: `${BASE}/versions/:versionId/signing-request`,
    pathParams: { id: 'fiscal_period_id', versionId: 'version_id' },
  },
  mcp: {
    name: 'gnubok_request_arsredovisning_signatures',
    title: 'Request Annual Report Signatures',
    description:
      'Stage sending a locked årsredovisning version to the board for BankID signing, one link per signer slot, mailed at approval. Each board member signs in person; the last signature makes the version signed.',
    visibility: 'search',
    keywords: ['signera årsredovisning', 'styrelsen signerar', 'underskrift årsredovisning', 'bankid årsredovisning', 'skicka årsredovisning för underskrift'],
    stage: {
      pendingType: 'request_arsredovisning_signatures',
      title: () => stagedTitle('request_arsredovisning_signatures')`Skicka årsredovisningen till styrelsen för underskrift med BankID`,
    },
  },
  run: async (ctx, input, { dryRun }) =>
    (await boardSigning()).requestArsredovisningSignatures(
      ctx,
      {
        fiscalPeriodId: input.fiscal_period_id,
        versionId: input.version_id,
        signers: input.signers.map((s) => ({ signatureId: s.signature_id, email: s.email ?? null, userId: s.user_id ?? null })),
        message: input.message ?? null,
        expiresInDays: input.expires_in_days ?? null,
        sendEmail: input.send_email,
        createdVia: ctx.pendingOperationId ? 'mcp' : 'api',
      },
      { dryRun },
    ),
})

/**
 * The MCP staging answer when nothing can be removed. The service answers
 * ARSREDOVISNING_SIGNER_ROSTER_LOCKED for every signature_id that is not on
 * the roster (v1 keeps that answer) and for the last signer on the roster
 * whom the locked version has. So the agent is told what is known: which slots
 * can be removed, where to find them, and that the person who signs instead
 * is added before the last signer is removed. English without Swedish
 * letters, so message_sv stays the registry's (isSwedishUserMessage).
 */
function removeSignatoryRefusal(
  failure: { code: string },
  input: Record<string, unknown>,
  keyScopes?: readonly ApiKeyScope[],
): Error | undefined {
  if (failure.code !== 'ARSREDOVISNING_SIGNER_ROSTER_LOCKED') return undefined
  const signatureId = String(input.signature_id)
  const fiscalPeriodId = String(input.fiscal_period_id)
  const canList = !keyScopes || hasScope([...keyScopes], 'reports:read')
  const lastSigner =
    'The last signer on the roster cannot be removed while the locked version has that person (they would still be on the roster): add the person who signs instead with gnubok_add_arsredovisning_signature first, then remove this one.'
  return codedRefusal(
    failure.code,
    `No signer with signature_id ${signatureId} can be removed from the roster of fiscal period ${fiscalPeriodId}. ` +
      'The id may be wrong, already removed, in another fiscal period, signed or declined while unbound, or bound to a version older than the last locked one; the person may be on a version filed or registered at Bolagsverket, which keeps its signers; or the person is the last signer on the roster and the locked version has them. ' +
      (canList
        ? 'gnubok_list_arsredovisning_signatories lists the roster the next lock binds, with the signature_id of each slot.'
        : 'This key lacks the reports:read scope that gnubok_list_arsredovisning_signatories needs: ask the user to check the signer roster on the annual report page in Accounted.'),
    canList
      ? {
          description: `List the roster, then stage the removal again with the signature_id of the person to remove. ${lastSigner}`,
          tool: 'gnubok_list_arsredovisning_signatories',
          args: { fiscal_period_id: fiscalPeriodId },
        }
      : {
          description: `This key cannot list the slots (reports:read). Ask the user to check the signer roster on the annual report page in Accounted, or to reconnect the connector so its key carries reports:read. ${lastSigner}`,
        },
  )
}

export const arsredovisningRemoveSignatory = defineOperation({
  id: 'arsredovisning.remove-signatory',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Remove a signer from the årsredovisning roster.',
    description:
      'Takes a signer off the roster the next finalize binds. signature_id is a slot GET .../signatures lists. An unbound pending slot is deleted. For a slot the last locked version has bound, the roster first starts from that locked roster (its signers are copied into unbound slots, unless the roster has already changed since the lock) and that person\'s copy is deleted. A slot a version has bound is never changed: the locked version keeps its signers, and the change reaches the document when the roster is confirmed (PATCH .../compliance {"signer_roster_confirmed": true}) and a new version is finalized. Any roster change clears the signer roster confirmation. Idempotent. Dry-runnable.',
    useWhen: 'A signer was added by mistake or has left the board, before or after a version was finalized.',
    doNotUseFor: 'Declining a bound slot (PATCH .../signatures/{signatureId} {"status": "declined"}).',
    pitfalls: [
      'A signature_id that is not on the roster (unknown, already removed, of another period, signed or declined while unbound, or bound to a version older than the last locked one) answers 409 ARSREDOVISNING_SIGNER_ROSTER_LOCKED. GET .../signatures lists the roster.',
      'A signer of a version filed or registered at Bolagsverket (that version\'s slot, or the person\'s copy on a roster changed since) answers 409 ARSREDOVISNING_SIGNER_ROSTER_LOCKED: the filed version keeps its signers. A signer added after the filing can still be removed.',
      'The last signer on the roster cannot be removed while the last locked version has that person (409 ARSREDOVISNING_SIGNER_ROSTER_LOCKED): an empty roster reads as the locked one, so they would still be on it. Add the person who signs instead first (POST .../signatures), then remove this one.',
      'The first change after a lock gives the slots new ids. The id of the locked slot still removes that person while they are on the roster; list the roster again for the new ids.',
      'A removal that leaves the whole roster equal to the locked one, role and name to the letter (the one signer added after the lock is removed again, and nothing else changed), drops the unbound slots: GET .../signatures then answers the locked version\'s slots again.',
      'Takes no body.',
    ],
    example: { response: { data: { signature_id: '5b1c…', deleted: true }, meta: META } },
  },
  input: z.object({ fiscal_period_id: FISCAL_PERIOD_ID, signature_id: SIGNATURE_ID }),
  output: z.object({ signature_id: z.string().uuid(), deleted: z.literal(true) }),
  errorCodes: ['ARSREDOVISNING_SIGNER_ROSTER_LOCKED'],
  http: {
    method: 'DELETE',
    path: `${BASE}/signatures/:signatureId`,
    pathParams: { id: 'fiscal_period_id', signatureId: 'signature_id' },
  },
  mcp: {
    name: 'gnubok_remove_arsredovisning_signature',
    title: 'Remove Annual Report Signer',
    description:
      'Stage removing a signer from the årsredovisning roster the next lock binds, also one a locked version has bound (that version keeps its slots). Confirm the roster and lock a new version for the change to count. Clears the roster confirmation.',
    visibility: 'search',
    keywords: ['ta bort undertecknare', 'undertecknare', 'styrelseledamot', 'avgått', 'årsredovisning', 'underskrift'],
    stage: {
      pendingType: 'remove_arsredovisning_signature',
      title: (_input, preview) =>
        stagedTitle('remove_arsredovisning_signature')`Ta bort undertecknare: ${String(preview?.signer_name ?? '')} (${String(preview?.role ?? '')})`,
      refusal: removeSignatoryRefusal,
    },
  },
  run: async (ctx, { fiscal_period_id, signature_id }, { dryRun }) =>
    (await workflow()).removeArsredovisningSignatory(ctx, fiscal_period_id, signature_id, { dryRun }),
})

// ─────────────────────────────────────────────────────────────────
// iXBRL pre-flight
// ─────────────────────────────────────────────────────────────────

export const arsredovisningValidateIxbrl = defineOperation({
  id: 'arsredovisning.validate-ixbrl',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Pre-flight the generated iXBRL årsredovisning against Bolagsverket\'s kontrollera rules.',
    description:
      'Generates the K2 inline XBRL document (the live draft, or a frozen version with version_id) and runs the local mirror of Bolagsverket\'s kontrollera checks on it, plus a generation dry run and the 5 MB size limit. Issues carry the Bolagsverket code where one exists (e.g. 1107 missing signers) or ACC-*. Nothing is sent to Bolagsverket. Read-only.',
    useWhen: 'Before a digital filing, or to see why the iXBRL document is not ready.',
    doNotUseFor:
      'The ÅRL/K2 completeness checks per stage (gnubok_validate_arsredovisning), or the document itself (GET .../arsredovisning/ixbrl, v1 only).',
    pitfalls: [
      // K3 documents exist behind NEXT_PUBLIC_K3_IXBRL_ENABLED (default off)
      // or a company's own K3 switch (k3-release.ts). The docs are the same
      // for every company, so they name the switch and do not read it.
      k3IxbrlReleased()
        ? 'K2 and K3 aktiebolag: a K3 year is checked with the K3 rules (ACC-K3-*), and a K3 document built from fallbacks (equity from closing balances, the summary cash flow) does not pass.'
        : 'K2 aktiebolag. A K3 year only for an aktiebolag that K3 is switched on for, until K3 opens for every company: it is then checked with the K3 rules (ACC-K3-*), and any other K3 year is refused. Direct filing of K3 is a separate gate and stays closed.',
      'A validation with issues still answers 200; read ok and error_count.',
      'An unknown version_id answers 404 NOT_FOUND.',
    ],
    example: {
      request: { fiscal_period_id: '7c2b…' },
      response: {
        data: {
          ok: false,
          issues: [{ code: '1107', severity: 'error', message: 'Underskrifter saknas.' }],
          error_count: 1,
          warning_count: 0,
          generated_bytes: 84211,
          entry_point: 'k2-ab-risbs-2024-09-12',
          period: { start: '2026-01-01', end: '2026-12-31' },
          annual_report_version_id: null,
        },
        meta: META,
      },
    },
  },
  input: z.object({
    fiscal_period_id: FISCAL_PERIOD_ID,
    version_id: z.string().uuid().optional().describe('A frozen version (annual_report_version_id); omit for the live draft.'),
    proposed_dividend: z.coerce
      .number()
      .min(0)
      .optional()
      .describe('Live draft only: proposed dividend in whole SEK for the resultatdisposition.'),
  }),
  output: z.object({
    ok: z.boolean(),
    issues: z.array(z.object({ code: z.string(), severity: z.enum(['error', 'warn']), message: z.string() })),
    error_count: z.number().int(),
    warning_count: z.number().int(),
    generated_bytes: z.number().int(),
    entry_point: z.string(),
    period: z.object({ start: z.string(), end: z.string() }),
    annual_report_version_id: z.string().nullable(),
  }),
  errorCodes: ['PERIOD_NOT_FOUND', 'NOT_FOUND'],
  http: { method: 'GET', path: `${BASE}/ixbrl/validate`, pathParams: { id: 'fiscal_period_id' } },
  mcp: {
    name: 'gnubok_validate_arsredovisning_ixbrl',
    title: 'Validate Annual Report iXBRL',
    description:
      'Pre-flight the generated iXBRL årsredovisning (live draft or a frozen version) against Bolagsverket\'s kontrollera rules, plus generation and the 5 MB limit. Different from gnubok_validate_arsredovisning (the ÅRL/K2 completeness checks). Sends nothing.',
    keywords: ['ixbrl', 'kontrollera', 'bolagsverket', 'digital inlämning', 'årsredovisning', 'validera'],
  },
  run: async (ctx, { fiscal_period_id, version_id, proposed_dividend }) =>
    (await files()).validateArsredovisningIxbrl(ctx, { fiscal_period_id, version_id, proposed_dividend }),
})
