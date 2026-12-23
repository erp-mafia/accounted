'use client'

import * as React from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { SignatureEvidencePicker, useMarkSignedByHand, useSignatureEvidence } from '@/components/bokslut/SignatureEvidence'
import { DocumentArrowDownIcon } from '@/components/icons'
import { cancelSigningRequest, signingErrorBody } from '@/components/signing/signing-client'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { useToast } from '@/components/ui/use-toast'
import type { SignatureRequest } from '@/lib/bokslut/arsredovisning/signature-service'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import type { SigningRequestView } from '@/lib/signing/requests'
import { useAnnualReportFlow, type BoardSigningMethod } from './flow-context'
import { SignerRow } from './signers'

/**
 * "Så skriver styrelsen under": BankID (recommended) or paper, a free choice.
 * One version is signed one way (ÅRL 2 kap. 7 §, signing-track.ts), so the
 * step offers the choice only while the version is on neither track.
 */
export function SigningMethodChoice({
  value,
  onChange,
  disabled,
  title,
}: {
  value: BoardSigningMethod
  onChange: (method: BoardSigningMethod) => void
  disabled: boolean
  title?: string
}) {
  const t = useTranslations('annualReportFlow')
  const name = React.useId()
  const options: { value: BoardSigningMethod; label: string; help: string; recommended?: boolean }[] = [
    { value: 'bankid', label: t('signatures.method_bankid'), help: t('signatures.method_bankid_help'), recommended: true },
    { value: 'paper', label: t('signatures.method_paper'), help: t('signatures.method_paper_help') },
  ]
  return (
    <div className="space-y-2">
      <div role="radiogroup" aria-label={t('signatures.method_title')} title={title}>
        {options.map((option) => (
          <label
            key={option.value}
            className="flex cursor-pointer items-start gap-3 border-b-hairline py-3 has-disabled:cursor-not-allowed"
          >
            <input
              type="radio"
              name={name}
              className="mt-0.5 h-4 w-4 shrink-0 accent-foreground"
              checked={value === option.value}
              disabled={disabled}
              onChange={() => onChange(option.value)}
            />
            <span className="min-w-0">
              <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-strong">
                {option.label}
                {option.recommended ? (
                  <span className="text-xs font-normal text-muted-foreground">{t('signatures.method_recommended')}</span>
                ) : null}
              </span>
              <span className="mt-0.5 block text-xs leading-[18px] text-pretty text-muted-foreground">{option.help}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="text-xs leading-[18px] text-muted-foreground">{t('signatures.method_one_way')}</p>
    </div>
  )
}

/**
 * The board's paper signing of a locked version, inline in step 8: the
 * version to print, the day each board member signed, the signed copy (one
 * upload for the whole board) and a tick that everyone listed signed the
 * original. Saving marks each pending board slot signed exactly as the
 * one-page view's "Markera som signerad" does (SignatureEvidence.tsx); the
 * evidence stays required. The revisor's påteckning is not here: it is
 * recorded on the one-page view.
 */
export function PaperSigning({
  versionId,
  board,
  expired,
  pdfHref,
  onRecorded,
  onSavingChange,
  rosterStale = false,
  stepBusy = false,
}: {
  versionId: string
  /** The version's board slots (no revisor), signed and pending. */
  board: readonly SignatureRequest[]
  /**
   * BankID requests of the version past their expiry: the server still
   * counts them as open, so they are cancelled first, as a new sending does.
   */
  expired: readonly SigningRequestView[]
  pdfHref: string
  onRecorded: () => Promise<void> | void
  /** Told while a save runs, so the step holds its own controls (the method choice, "Lås ny version"). */
  onSavingChange?: (saving: boolean) => void
  /** The roster's last read failed: what is pending may be stale, so nothing is saved until a read succeeds. */
  rosterStale?: boolean
  /**
   * The step runs a change of its own ("Lås ny version", sending, adding a
   * signer): a save started now would target a version that may be replaced
   * before it lands, so it waits.
   */
  stepBusy?: boolean
}) {
  const t = useTranslations('annualReportFlow')
  const tSteps = useTranslations('annualReportSteps')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { formatDateLong } = useFormat()
  const { periodId, canWrite, lockedTitle, readFailed } = useAnnualReportFlow()
  // Slots recorded by this form: pending no more, whether or not the roster
  // has been read again yet, so a second save never sends them twice.
  const [recordedIds, setRecordedIds] = React.useState<ReadonlySet<string>>(() => new Set())
  const pending = board.filter((slot) => slot.status === 'pending' && !recordedIds.has(slot.id))
  const evidence = useSignatureEvidence(pending.length > 0)
  const markSigned = useMarkSignedByHand()
  const [today] = React.useState(() => todayIsoStockholm())
  const [dates, setDates] = React.useState<Record<string, string>>({})
  const [confirmed, setConfirmed] = React.useState(false)
  const [saving, setSavingState] = React.useState(false)
  // A BankID link that could not be cancelled is said beside Spara, where it was pressed.
  const [cancelFailure, setCancelFailure] = React.useState<string | null>(null)
  const setSaving = (next: boolean) => {
    setSavingState(next)
    onSavingChange?.(next)
  }
  const dateOf = (slotId: string) => dates[slotId] ?? today

  const ready = pending.length > 0 && evidence.ready && confirmed && pending.every((slot) => dateOf(slot.id) !== '')
  // An upload in progress replaces the picked copy when it lands: nothing is saved with the old one meanwhile.
  const held = !canWrite || saving || readFailed || rosterStale || stepBusy || evidence.uploading

  const save = async () => {
    if (!ready || held) return
    setSaving(true)
    setCancelFailure(null)
    let recorded = 0
    try {
      for (const request of expired) {
        try {
          await cancelSigningRequest(request.signing_request_id)
        } catch (error) {
          // A link this member may not cancel (only its sender, an owner or
          // an admin may) keeps the version on the BankID track: say so and
          // mark nothing, rather than let the server refuse the first slot
          // with a reason that does not fit.
          setCancelFailure(`${t('signatures.paper_cancel_failed')}: ${getErrorMessage(signingErrorBody(error) ?? error, { locale })}`)
          return
        }
      }
      for (const slot of pending) {
        const signed = await markSigned(
          {
            periodId,
            signatureId: slot.id,
            versionId,
            method: 'paper_original',
            reference: evidence.reference,
            date: dateOf(slot.id),
          },
          { quiet: true },
        )
        // Its toast said why; the slots after it wait for the next save.
        if (!signed) break
        recorded += 1
        setRecordedIds((current) => new Set(current).add(slot.id))
      }
      if (recorded === pending.length) {
        setConfirmed(false)
        toast({ title: t('signatures.paper_recorded') })
      }
    } finally {
      // Always read the roster again, also when nothing was recorded: a mark
      // that reached the server but lost its answer, or a slot a colleague
      // signed meanwhile, must not hold the form on a slot that is done.
      try {
        await onRecorded()
      } finally {
        setSaving(false)
      }
    }
  }

  return (
    <div className="space-y-4">
      {pending.length > 0 ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <p className="min-w-0 flex-1 text-xs leading-[18px] text-pretty text-muted-foreground">
            {tSteps('filing_paper_step_sign')} {t('signatures.paper_dates')}
          </p>
          <Button asChild variant="outline" size="toolbar" className="shrink-0">
            <a href={pdfHref} target="_blank" rel="noopener noreferrer">
              <DocumentArrowDownIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('filing.download_for_signing')}
            </a>
          </Button>
        </div>
      ) : null}

      <ul className="list-none p-0">
        {board.map((slot) => (
          <SignerRow key={slot.id} name={slot.signer_name} role={slot.role}>
            {slot.status === 'signed' || recordedIds.has(slot.id) ? (
              <span className="text-xs font-medium text-success">
                {slot.status === 'signed' && slot.signed_at ? t('signatures.signed_on', { date: formatDateLong(slot.signed_at) }) : t('signatures.signed')}
              </span>
            ) : slot.status === 'pending' ? (
              <Input
                type="date"
                value={dateOf(slot.id)}
                onChange={(event) => setDates((current) => ({ ...current, [slot.id]: event.target.value }))}
                aria-label={t('signatures.paper_date_label', { name: slot.signer_name })}
                disabled={!canWrite || saving}
                title={lockedTitle}
                className="w-40"
              />
            ) : (
              <span className="text-xs text-muted-foreground">{t('signatures.waiting')}</span>
            )}
          </SignerRow>
        ))}
      </ul>

      {pending.length > 0 ? (
        <>
          <SignatureEvidencePicker
            evidence={evidence}
            uploadDisabled={!canWrite || saving}
            title={lockedTitle}
            buttonSize="toolbar"
          />
          <label className="flex cursor-pointer items-start gap-2.5 text-[13px] leading-5 text-foreground has-disabled:cursor-not-allowed">
            <Checkbox
              checked={confirmed}
              onCheckedChange={(checked) => setConfirmed(checked === true)}
              disabled={!canWrite || saving}
              className="mt-0.5"
            />
            <span>{t('signatures.paper_confirm')}</span>
          </label>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-end">
            {cancelFailure ? (
              <p role="alert" className="min-w-0 flex-1 text-[12px] leading-4 text-destructive">{cancelFailure}</p>
            ) : !evidence.ready ? (
              <p className="min-w-0 flex-1 text-xs leading-[18px] text-muted-foreground">{tSteps('signature_evidence_hint')}</p>
            ) : null}
            <Button
              size="toolbar"
              className="shrink-0 self-end sm:self-auto"
              onClick={() => void save()}
              loading={saving}
              disabled={held || !ready}
              title={!canWrite ? lockedTitle : undefined}
            >
              {t('signatures.paper_save')}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  )
}
