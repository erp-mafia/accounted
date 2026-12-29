/**
 * A K2 report's issues in the nine steps: each keeps its kind (question,
 * approval, deviation), its step and what holds an approval. What reads K3
 * questions and holds (the K3 editor's codes, the year outside what the K3
 * document covers) takes K3 codes only, so none of this moves with it.
 */
import { describe, expect, it } from 'vitest'
import type { AnnualReportComplianceIssue } from '../../compliance-types'
import { flowIssueKind, flowStepForIssue, inFlowTerms, issuesByFlowStep, requiredQuestions } from '../issues'
import { deriveFlowSteps, firstOpenFlowStep, type FlowFacts } from '../state'
import type { AnnualReportFlowStepKey } from '../steps'

type Section = AnnualReportComplianceIssue['section']
type Kind = ReturnType<typeof flowIssueKind>

/** Every code a K2 report can raise (completeness.ts, eligibility.ts), with its section, kind and step. */
const K2_ISSUES: ReadonlyArray<readonly [string, Section, Kind, AnnualReportFlowStepKey]> = [
  ['AR-YEAR-NOT-CLOSED', 'statements', 'deviation', 'income_statement'],
  ['AR-EQUITY-SPECIFICATION-MISMATCH', 'statements', 'deviation', 'income_statement'],
  ['AR-BALANCE-MISMATCH', 'statements', 'deviation', 'balance_sheet'],
  ['AR-RESULT-MISSING', 'statements', 'deviation', 'income_statement'],
  ['AR-RESULT-MISMATCH', 'statements', 'deviation', 'income_statement'],
  ['AR-STATEMENTS-EMPTY', 'statements', 'deviation', 'income_statement'],
  ['AR-IXBRL-STATEMENT-MISMATCH', 'statements', 'deviation', 'balance_sheet'],
  ['AR-COMPARATIVE-MISSING', 'statements', 'deviation', 'income_statement'],
  ['AR-COMPARATIVE-YEAR-MISSING', 'statements', 'deviation', 'income_statement'],
  ['AR-EQUITY-BELOW-HALF-SHARE-CAPITAL', 'management_report', 'deviation', 'directors_report'],
  ['AR-OVERVIEW-STATED', 'management_report', 'deviation', 'directors_report'],
  ['AR-SHARE-COUNT-REGISTER-MISMATCH', 'notes', 'deviation', 'notes'],
  ['AR-FISCAL-PERIOD-INVALID', 'company', 'deviation', 'company'],
  ['AR-FISCAL-PERIOD-TOO-LONG', 'company', 'deviation', 'company'],
  ['AR-COMPANY-NAME', 'company', 'deviation', 'company'],
  ['AR-COMPANY-ORGNR', 'company', 'deviation', 'company'],
  ['AR-COMPANY-REGISTERED-OFFICE', 'company', 'question', 'company'],
  ['AR-K2-ASSESSMENT-UNCONFIRMED', 'scope', 'approval', 'company'],
  ['AR-MANAGEMENT-DESCRIPTION', 'management_report', 'question', 'directors_report'],
  ['AR-MANAGEMENT-EVENTS', 'management_report', 'question', 'directors_report'],
  ['AR-MANAGEMENT-UNCONFIRMED', 'management_report', 'approval', 'directors_report'],
  ['AR-MANAGEMENT-DISPOSITION', 'management_report', 'question', 'disposition'],
  ['AR-DIVIDEND-EXCEEDS-EQUITY', 'management_report', 'deviation', 'disposition'],
  ['AR-DIVIDEND-PRUDENCE-UNCONFIRMED', 'management_report', 'question', 'disposition'],
  ['AR-EF-MEMBER-INFO', 'management_report', 'question', 'directors_report'],
  ['AR-EF-MEMBER-AMOUNTS', 'management_report', 'question', 'directors_report'],
  ['AR-EF-FORLAGSINSATSER-DIVIDEND', 'management_report', 'deviation', 'directors_report'],
  ['AR-NOTES-EMPTY', 'notes', 'deviation', 'notes'],
  ['AR-NOTE-LONG-DEBT-UNCONFIRMED', 'notes', 'question', 'notes'],
  ['AR-NOTE-SECURITIES-UNCONFIRMED', 'notes', 'question', 'notes'],
  ['AR-NOTE-CONTINGENT-UNCONFIRMED', 'notes', 'question', 'notes'],
  ['AR-NOTE-PARENT-UNCONFIRMED', 'notes', 'question', 'notes'],
  ['AR-NOTE-EMPLOYEES-UNKNOWN', 'notes', 'question', 'notes'],
  ['AR-NOTE-REVALUATION-RESERVE', 'notes', 'question', 'notes'],
  ['AR-SIGNERS-MISSING', 'signatures', 'question', 'signatures'],
  ['AR-SIGNER-ROSTER-UNCONFIRMED', 'signatures', 'approval', 'signatures'],
  ['AR-AUDITOR-SIGNER-MISSING', 'signatures', 'deviation', 'signatures'],
  ['AR-SIGNATURES-INCOMPLETE', 'signatures', 'deviation', 'signatures'],
  ['AR-SIGNATURE-DATE-INVALID', 'signatures', 'deviation', 'signatures'],
  ['AR-SIGNATURE-BEFORE-PERIOD-END', 'signatures', 'deviation', 'signatures'],
  ['AR-SIGNATURE-IN-FUTURE', 'signatures', 'deviation', 'signatures'],
  ['AR-AGM-DATE', 'agm', 'question', 'filing'],
  ['AR-AGM-DISPOSITION-OUTCOME', 'agm', 'question', 'filing'],
  ['AR-AGM-ALTERNATIVE-MISSING', 'agm', 'question', 'filing'],
  ['AR-AUDITOR-REPORT-MISSING', 'filing', 'question', 'filing'],
  ['AR-SCOPE-ENTITY', 'scope', 'deviation', 'company'],
  ['AR-SCOPE-ENTITY-FRAMEWORK', 'scope', 'deviation', 'company'],
  ['AR-SCOPE-CURRENCY', 'scope', 'deviation', 'company'],
  ['AR-SCOPE-LIQUIDATION', 'scope', 'deviation', 'company'],
  ['AR-SCOPE-LIQUIDATION-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-AUDITOR-REQUIRED-FORENING', 'scope', 'deviation', 'company'],
  ['AR-K2-PUBLIC', 'scope', 'deviation', 'company'],
  ['AR-K2-PUBLIC-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-LISTED', 'scope', 'deviation', 'company'],
  ['AR-K2-LISTED-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-LARGE', 'scope', 'deviation', 'company'],
  ['AR-K2-SIZE-UNKNOWN', 'scope', 'deviation', 'company'],
  ['AR-K2-LARGE-GROUP', 'scope', 'deviation', 'company'],
  ['AR-K2-GROUP-SIZE-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-PARENT-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-CONSOLIDATED', 'scope', 'deviation', 'company'],
  ['AR-K2-CONSOLIDATION-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-PROPERTY', 'scope', 'deviation', 'company'],
  ['AR-K2-PROPERTY-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-DEFERRED-TAX', 'scope', 'deviation', 'company'],
  ['AR-K2-DEFERRED-TAX-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-CONVERTIBLE', 'scope', 'deviation', 'company'],
  ['AR-K2-CONVERTIBLE-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-CRYPTO', 'scope', 'deviation', 'company'],
  ['AR-K2-CRYPTO-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-FOREIGN-BRANCH', 'scope', 'deviation', 'company'],
  ['AR-K2-FOREIGN-BRANCH-UNKNOWN', 'scope', 'question', 'company'],
  ['AR-K2-SHARE-PAYMENT', 'scope', 'deviation', 'company'],
  ['AR-K2-SHARE-PAYMENT-UNKNOWN', 'scope', 'question', 'company'],
]

function issue(code: string, section: Section, severity: AnnualReportComplianceIssue['severity'] = 'error'): AnnualReportComplianceIssue {
  return { code, section, severity, message: code }
}

describe('a K2 report in the nine steps', () => {
  it.each(K2_ISSUES)('keeps %s (%s) a %s on %s', (code, section, kind, step) => {
    expect(flowIssueKind({ code })).toBe(kind)
    expect(flowStepForIssue(issue(code, section))).toBe(step)
  })

  it('says where the nine steps ask for the note on the uppskrivningsfond, not the one-page view', () => {
    const asked = { ...issue('AR-NOTE-REVALUATION-RESERVE', 'notes'), remediation: 'Skriv texten under Noter att skriva.' }
    expect(inFlowTerms(asked).remediation).toBe('Svara under Uppskrivningsfond i steget Noter; svaret sparas direkt.')
    expect(requiredQuestions(issuesByFlowStep([asked]).notes)).toHaveLength(1)
  })

  it('holds each approval on its required questions alone, and reads the steps as before', () => {
    const issues = [
      issue('AR-K2-PUBLIC-UNKNOWN', 'scope'),
      issue('AR-K2-LARGE', 'scope'),
      issue('AR-K2-ASSESSMENT-UNCONFIRMED', 'scope'),
      issue('AR-BALANCE-MISMATCH', 'statements'),
      issue('AR-NOTE-LONG-DEBT-UNCONFIRMED', 'notes'),
      issue('AR-MANAGEMENT-UNCONFIRMED', 'management_report'),
      issue('AR-SIGNERS-MISSING', 'signatures'),
      issue('AR-AUDITOR-SIGNER-MISSING', 'signatures', 'warning'),
    ]
    const byStep = issuesByFlowStep(issues)
    expect(requiredQuestions(byStep.company).map((open) => open.code)).toEqual(['AR-K2-PUBLIC-UNKNOWN'])
    expect(byStep.company.deviations.map((open) => open.code)).toEqual(['AR-K2-LARGE'])
    expect(requiredQuestions(byStep.notes).map((open) => open.code)).toEqual(['AR-NOTE-LONG-DEBT-UNCONFIRMED'])

    const approved = { company: 'v1.a', income_statement: 'v1.b', balance_sheet: 'v1.c', tax: 'v1.d', disposition: 'v1.e', notes: 'v1.f', directors_report: 'v1.g' }
    const facts: FlowFacts = {
      approvals: approved,
      fingerprints: approved,
      issues,
      locked: false,
      signatures: 'open',
      filing: 'open',
      agmRecorded: false,
    }
    const states = deriveFlowSteps(facts)
    expect(states.map((state) => [state.key, state.status, state.questions, state.required, state.deviations])).toEqual([
      ['company', 'changed', 1, 1, 1],
      ['income_statement', 'approved', 0, 0, 0],
      ['balance_sheet', 'approved', 0, 0, 1],
      ['tax', 'approved', 0, 0, 0],
      ['disposition', 'approved', 0, 0, 0],
      ['notes', 'changed', 1, 1, 0],
      ['directors_report', 'changed', 0, 0, 0],
      ['signatures', 'open', 1, 1, 1],
      ['filing', 'open', 0, 0, 0],
    ])
    expect(firstOpenFlowStep(states)).toBe('company')
  })
})
