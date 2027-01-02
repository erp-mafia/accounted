'use client'

import { createContext, useContext } from 'react'
import type { AnnualReportCapabilities } from '@/lib/bokslut/arsredovisning/capabilities'
import type {
  AnnualReportDisclosureState,
  AnnualReportEligibilityResult,
  AnnualReportProfile,
  AnnualReportValidationResult,
  AnnualReportVersionSummary,
} from '@/lib/bokslut/arsredovisning/compliance-types'
import type { ComparisonFiguresState } from '@/lib/bokslut/arsredovisning/comparison-figures'
import type { OverviewYearsState } from '@/lib/bokslut/arsredovisning/flerarsoversikt-years'
import type { FlowStepIssues } from '@/lib/bokslut/arsredovisning/flow/issues'
import type { FlowStepState, FlowTaxFacts } from '@/lib/bokslut/arsredovisning/flow/state'
import type { AnnualReportFlowStepKey, ApprovableStepKey } from '@/lib/bokslut/arsredovisning/flow/steps'
import type { StepApprovalView } from '@/lib/bokslut/arsredovisning/step-approvals'
import type { ArsredovisningData } from '@/lib/bokslut/arsredovisning/types'

/** What GET /arsredovisning answers next to the report. */
export interface FlowCompliance {
  profile: AnnualReportProfile
  disclosures: AnnualReportDisclosureState
  eligibility: AnnualReportEligibilityResult
  validation: AnnualReportValidationResult
  capabilities: AnnualReportCapabilities
  /** K2: the comparison column post by post (comparison-figures.ts); null when none can be stated. */
  comparison_figures?: ComparisonFiguresState | null
  /** The years of the flerårsöversikt that are not in the books (flerarsoversikt-years.ts). */
  overview_years?: OverviewYearsState | null
}

/**
 * The tax computation the Skatt step shows: the INK2 declaration as the
 * Inkomstdeklaration page reads it, its warnings, and whether it could be
 * read at all.
 */
export type FlowTax =
  /** gavaUnderlag: INK2 1.16, beside the facts an approval of the step is read from. */
  | { status: 'ready'; facts: FlowTaxFacts; gavaUnderlag: number; warnings: string[] }
  | { status: 'failed'; message: string | null }

/**
 * Everything a step of the nine-step årsredovisning reads and does through
 * its shell (AnnualReportFlow): the loaded document, where each step stands,
 * and the shared actions (approve, move, preview, read again).
 */
/** Which way the board signs a version: BankID in the app, or a paper original. */
export type BoardSigningMethod = 'bankid' | 'paper'

export interface AnnualReportFlowContextValue {
  periodId: string
  report: ArsredovisningData
  compliance: FlowCompliance
  tax: FlowTax
  versions: AnnualReportVersionSummary[]
  /** The version out for signature, signed or filed, which froze the content; null while it is a draft. */
  lockingVersion: AnnualReportVersionSummary | null
  approvals: Partial<Record<ApprovableStepKey, StepApprovalView>>
  states: FlowStepState[]
  issues: Record<AnnualReportFlowStepKey, FlowStepIssues>
  /** What each content step shows now; null for content that could not be read (nothing to approve). */
  fingerprints: Record<ApprovableStepKey, string | null>
  step: AnnualReportFlowStepKey
  /** The person tried to approve the step with questions left: its count turns amber. */
  tried: ReadonlySet<AnnualReportFlowStepKey>
  /** The person may write (not a viewer). */
  canWrite: boolean
  lockedTitle: string | undefined
  /** The INK2 page can send the return to Skatteverket (incomeTaxApiAvailable), beside its SRU files. */
  sendsReturn: boolean
  goTo: (step: AnnualReportFlowStepKey) => void
  /** The step after the current one, or null on the last. */
  nextStep: AnnualReportFlowStepKey | null
  previousStep: AnnualReportFlowStepKey | null
  /**
   * Approve the current content step as it reads now and move on, first
   * recording the confirmation the approval stands for when one is open
   * (issues.ts, approvalConfirmations). A step with a required question
   * left is not approved: it is marked as tried and the promise answers
   * false. Call it from the render the person approves (FlowFooter does):
   * after a save, let the page show the saved state first.
   */
  approveAndContinue: (step: ApprovableStepKey) => Promise<boolean>
  markTried: (step: AnnualReportFlowStepKey) => void
  /**
   * Read the report, its checks, the versions, the approvals and the tax
   * again (after a save). True once the page shows a report read after the
   * call began; false when the read failed (readFailed then holds).
   */
  reload: () => Promise<boolean>
  /**
   * The newest read of the report failed: the page may show an older report
   * than the one stored (a save landed, its read did not), so no step is
   * approved until a read is in. FlowFooter holds Godkänn and offers the read.
   */
  readFailed: boolean
  /**
   * Why the last approval was refused (the server answered no, or never
   * answered): FlowFooter says it in its note, where Godkänn was pressed.
   * Cleared when the next approval starts; only that step's footer says it.
   */
  approveFailure: { step: ApprovableStepKey; text: string } | null
  openPreview: () => void
  /** How the board signs, as picked in Underskrifter; null until picked. Kept while moving between steps. */
  signingMethod: BoardSigningMethod | null
  setSigningMethod: (method: BoardSigningMethod) => void
}

export const AnnualReportFlowContext = createContext<AnnualReportFlowContextValue | null>(null)

export function useAnnualReportFlow(): AnnualReportFlowContextValue {
  const value = useContext(AnnualReportFlowContext)
  if (!value) throw new Error('useAnnualReportFlow is used outside AnnualReportFlow')
  return value
}
