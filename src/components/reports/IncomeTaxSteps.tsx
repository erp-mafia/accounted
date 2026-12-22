'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { StepBar } from '@/components/ui/step-bar'
import { Stepper, stepperIds } from '@/components/ui/stepper'
import { formatWholeKronor } from '@/components/reports/DeclarationRutaRow'
import type { YearAtSkatteverket } from '@/components/reports/IncomeTaxSkatteverketStatus'
import {
  checkStepDone,
  incomeTaxLandingStep,
  type IncomeTaxCheckItems,
  type IncomeTaxPassedCheck,
  type IncomeTaxStep,
} from '@/lib/reports/income-tax-steps'
import { cn } from '@/lib/utils'

type StepsT = ReturnType<typeof useTranslations<'income_tax_steps'>>

/**
 * How long a return that is read waits for the year at Skatteverket before
 * the page opens without it. The read goes on, and Lämna in fills in when it
 * comes; it only decides where the page opens.
 */
const YEAR_WAIT_MS = 3000

/** The steps' tabs and panels (stepperIds): one stepper on the page. */
const STEP_IDS = 'income-tax-step'

/**
 * The page's steps. Where it opens (incomeTaxLandingStep) is decided once,
 * when the declaration and the year at Skatteverket are read, or the year is
 * YEAR_WAIT_MS late: `step` is null until then. After that the step is the
 * person's. Another räkenskapsår
 * mounts the page anew. A step chosen far down the page brings its top back
 * into view.
 */
export function useIncomeTaxStep(
  check: IncomeTaxCheckItems | null,
  year: YearAtSkatteverket,
): {
  step: IncomeTaxStep | null
  goTo: (step: IncomeTaxStep) => void
  /** The way on from Kontrollera and Granska; going on from Granska marks it reviewed. */
  next: () => void
  /** The person went on from Granska. */
  reviewed: boolean
  stepperRef: React.RefObject<HTMLDivElement | null>
} {
  const waitsForYear = check !== null && !year.settled
  const [yearLate, setYearLate] = useState(false)
  useEffect(() => {
    if (!waitsForYear) return
    const timer = window.setTimeout(() => setYearLate(true), YEAR_WAIT_MS)
    return () => window.clearTimeout(timer)
  }, [waitsForYear])
  const landing =
    check && (year.settled || yearLate)
      ? incomeTaxLandingStep({ cameBack: year.cameBack, atSkatteverket: year.atSkatteverket, check })
      : null
  const [chosen, setChosen] = useState<IncomeTaxStep | null>(null)
  if (chosen === null && landing !== null) setChosen(landing)
  const [reviewed, setReviewed] = useState(false)
  const stepperRef = useRef<HTMLDivElement | null>(null)
  const step = chosen ?? landing
  // Nästa keeps the keyboard's focus on itself, below the step it opens: the
  // focus moves to that step's top, so Tab goes on through it.
  const focusOpened = useRef(false)
  useEffect(() => {
    if (!focusOpened.current || step === null) return
    focusOpened.current = false
    document.getElementById(stepperIds(STEP_IDS, step).panel)?.focus({ preventScroll: true })
  }, [step])
  const goTo = (to: IncomeTaxStep) => {
    setChosen(to)
    const stepper = stepperRef.current
    if (stepper && stepper.getBoundingClientRect().top < 0) stepper.scrollIntoView({ block: 'start' })
  }
  const next = () => {
    if (step === 2) setReviewed(true)
    focusOpened.current = true
    goTo(step === 1 ? 2 : 3)
  }
  return { step, goTo, next, reviewed, stepperRef }
}

/** Kontrollera, Granska and Lämna in, each with its status. */
export function IncomeTaxStepper({
  step,
  onSelect,
  check,
  taxableResult,
  reviewed,
  year,
  stepperRef,
}: {
  step: IncomeTaxStep
  onSelect: (step: IncomeTaxStep) => void
  check: IncomeTaxCheckItems
  /** Överskott positive, underskott negative, whole kronor. */
  taxableResult: number
  /** The person went on from Granska. */
  reviewed: boolean
  year: YearAtSkatteverket
  stepperRef: React.RefObject<HTMLDivElement | null>
}) {
  const t = useTranslations('income_tax_steps')
  const checkDone = checkStepDone(check)
  return (
    <div ref={stepperRef} className="scroll-mt-20 print:hidden">
      <Stepper
        label={t('steps_label')}
        idBase={STEP_IDS}
        active={step}
        onSelect={(n) => onSelect(n as IncomeTaxStep)}
        steps={[
          { label: t('step_check'), sub: checkSub(t, check), done: checkDone, warn: !checkDone },
          { label: t('step_review'), sub: resultSub(t, taxableResult), done: reviewed || year.atSkatteverket },
          { label: t('step_file'), sub: fileSub(t, year), done: (year.view?.received ?? null) !== null },
        ]}
      />
    </div>
  )
}

/** Kontrollera's status, the most pressing first. */
function checkSub(t: StepsT, check: IncomeTaxCheckItems): string {
  if (check.toFix.length > 0) return t('sub_to_fix', { count: check.toFix.length })
  if (check.toConfirm > 0) return t('sub_to_confirm', { count: check.toConfirm })
  if (check.warnings.length > 0) return t('sub_warnings', { count: check.warnings.length })
  return t('sub_done')
}

/** Granska's status: the överskott or underskott the return comes to. */
function resultSub(t: StepsT, taxableResult: number): string {
  if (taxableResult > 0) return t('sub_surplus', { amount: formatWholeKronor(taxableResult) })
  if (taxableResult < 0) return t('sub_deficit', { amount: formatWholeKronor(-taxableResult) })
  return formatWholeKronor(0)
}

/** Lämna in's status: what Skatteverket has, else what is left to do. */
function fileSub(t: StepsT, year: YearAtSkatteverket): string {
  const received = year.view?.received ?? null
  if (received === 'final_tax') return t('sub_final_tax')
  if (received === 'filed') {
    const filedOn = year.overview?.stored?.filed?.statusDatum ?? null
    return filedOn ? t('sub_filed', { date: filedOn }) : t('sub_filed_undated')
  }
  if (year.view?.saved?.state === 'waiting') return t('sub_awaiting_signature')
  return t('sub_to_skatteverket')
}

/**
 * One step's content. A step that is not shown stays mounted, so what was
 * typed in it is kept and still stops the send until it is saved; on paper
 * the declaration itself (`printed`) is always there.
 */
export function StepPanel({
  step,
  active,
  printed = false,
  children,
}: {
  step: IncomeTaxStep
  active: IncomeTaxStep
  printed?: boolean
  children: ReactNode
}) {
  const shown = step === active
  return (
    <div
      role="tabpanel"
      id={stepperIds(STEP_IDS, step).panel}
      aria-labelledby={stepperIds(STEP_IDS, step).tab}
      tabIndex={-1}
      className={cn(
        'space-y-8 outline-none',
        !shown && 'hidden',
        !shown && printed && 'print:block',
        shown && !printed && 'print:hidden',
      )}
    >
      {children}
    </div>
  )
}

/** The way on from Kontrollera and Granska, filled once the step leaves nothing behind. Lämna in has none. */
export function IncomeTaxStepBar({
  step,
  check,
  note,
  onNext,
}: {
  step: IncomeTaxStep
  check: IncomeTaxCheckItems
  note?: ReactNode
  onNext: () => void
}) {
  const t = useTranslations('income_tax_steps')
  const tReports = useTranslations('reports')
  if (step === 3) return null
  const ready = step === 2 || checkStepDone(check)
  return (
    <StepBar
      className="print:hidden"
      note={
        <>
          {tReports('step_of', { current: step, total: 3 })}
          {note && <> · {note}</>}
        </>
      }
    >
      <Button variant={ready ? 'default' : 'outline'} onClick={onNext}>
        {step === 1 ? t('next_review') : t('next_file')}
      </Button>
    </StepBar>
  )
}

/** The checks Kontrollera made and found nothing in, one line each. */
export function PassedChecks({ passed }: { passed: readonly IncomeTaxPassedCheck[] }) {
  const t = useTranslations('income_tax_steps')
  if (passed.length === 0) return null
  return (
    <ul className="space-y-1 px-1">
      {passed.map((check) => (
        <li key={check} className="flex items-center gap-2 text-[13px] leading-5 text-muted-foreground">
          <StatusGlyph tone="ok" />
          {t(`check_${check}`)}
        </li>
      ))}
    </ul>
  )
}
