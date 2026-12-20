'use client'

import * as React from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { ArkivDocumentRow } from '@/app/api/arkiv/documents/route'
import { ArrowUpTrayIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import type { SignatureRequest } from '@/lib/bokslut/arsredovisning/signature-service'
import {
  documentEvidenceReference,
  evidenceDocumentId,
  orderEvidenceCandidates,
} from '@/lib/bokslut/arsredovisning/signature-evidence'
import { postDocumentForm } from '@/lib/documents/direct-upload'
import { DOCUMENT_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

/**
 * A signature recorded by hand on a locked årsredovisning version, shared by
 * the one-page view and step 8 (Underskrifter) of the nine steps: the signed
 * copy, picked from the archive or uploaded into it (one copy serves every
 * slot of the version), and the request that marks a slot signed with it.
 * The server keeps the rules (workflow-service.ts): the evidence is
 * required, the date lies between the lock and today, and one version is
 * signed one way (signing-track.ts).
 */

const SIGNATURE_EVIDENCE_REFERENCE_PATTERN =
  /^(archive|document|receipt):[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/

/** An archive document as the signed-copy picker shows it. */
type EvidenceDocument = Pick<ArkivDocumentRow, 'document_id' | 'title' | 'document_date' | 'created_at' | 'doc_type'>

/**
 * Evidence recorded by hand: a paper original, or an e-signature made in
 * another service (Scrive with BankID and the like). 'bankid' is written
 * only by the board's BankID signing in the app (SIGNING_METHOD_RESERVED).
 */
export type HandSigningMethod = 'paper_original' | 'advanced_e_signature'

const TEXT_LINK_CLASS =
  'text-foreground underline underline-offset-[3px] decoration-foreground/25 hover:decoration-foreground'

export interface SignatureEvidence {
  /** The evidence reference: document:<id> for an archive document, or one of the person's own. */
  reference: string
  setReference: (reference: string) => void
  /** The reference has the shape the server takes. */
  ready: boolean
  /** The archive documents the picker lists; null until loaded. */
  documents: EvidenceDocument[] | null
  /** The archive could not be read: the picker says so instead of "empty". */
  failed: boolean
  retry: () => void
  uploading: boolean
  upload: (file: File) => Promise<void>
  /** The archive document the reference points at, when it is one the picker lists. */
  pickedDocumentId: string | null
}

/**
 * The signed copy of a version. The signed copy is picked from (or uploaded
 * into) the archive: the evidence reference used to be typed by hand, and
 * nobody could know an archive id to type (PH 186). The archive is the
 * company's, not the year's: it is read once, when `enabled` (a locked
 * version to sign).
 */
export function useSignatureEvidence(enabled: boolean): SignatureEvidence {
  const tSteps = useTranslations('annualReportSteps')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [reference, setReference] = React.useState('')
  const [documents, setDocuments] = React.useState<EvidenceDocument[] | null>(null)
  const [failed, setFailed] = React.useState(false)
  const [uploading, setUploading] = React.useState(false)

  React.useEffect(() => {
    if (!enabled || documents !== null) return
    let cancelled = false
    fetch('/api/arkiv/documents?limit=100')
      .then((response) => {
        if (!response.ok) throw new Error(String(response.status))
        return response.json()
      })
      .then((body: { data?: EvidenceDocument[] }) => {
        if (cancelled) return
        setFailed(false)
        setDocuments(orderEvidenceCandidates(body.data ?? []))
      })
      .catch(() => {
        if (cancelled) return
        setFailed(true)
        setDocuments([])
      })
    return () => {
      cancelled = true
    }
  }, [enabled, documents])

  // Upload the signed copy into the archive (kept seven years, BFL 7 kap.)
  // and point the evidence at it.
  const upload = React.useCallback(
    async (file: File) => {
      setUploading(true)
      try {
        const form = new FormData()
        form.append('upload_source', 'file_upload')
        form.append('dedupe_by_content', 'true')
        const response = await postDocumentForm('/api/documents', form, file)
        const body = await response.json().catch(() => null)
        const documentId: string | undefined = body?.data?.id
        if (!response.ok || !documentId) {
          throw new Error(getErrorMessage(body?.error, { locale }))
        }
        const uploaded: EvidenceDocument = {
          document_id: documentId,
          title: file.name,
          document_date: null,
          created_at: new Date().toISOString(),
          doc_type: null,
        }
        setDocuments((current) => [uploaded, ...(current ?? []).filter((document) => document.document_id !== documentId)])
        setReference(documentEvidenceReference(documentId))
      } catch (err) {
        toast({
          title: tSteps('signature_document_upload_error'),
          description: err instanceof Error ? getErrorMessage(err, { locale }) : undefined,
          variant: 'destructive',
        })
      } finally {
        setUploading(false)
      }
    },
    [locale, tSteps, toast],
  )

  const retry = React.useCallback(() => {
    setFailed(false)
    setDocuments(null)
  }, [])

  const pickedId = evidenceDocumentId(reference)
  const pickedDocumentId = pickedId && documents?.some((document) => document.document_id === pickedId) ? pickedId : null

  return {
    reference,
    setReference,
    ready: SIGNATURE_EVIDENCE_REFERENCE_PATTERN.test(reference.trim()),
    documents,
    failed,
    retry,
    uploading,
    upload,
    pickedDocumentId,
  }
}

/**
 * "Underskrivet exemplar": the archive's documents to pick the signed copy
 * from, an upload of it, and a field for a reference of one's own.
 */
export function SignatureEvidencePicker({
  evidence,
  uploadDisabled,
  title,
  buttonSize = 'default',
}: {
  evidence: SignatureEvidence
  uploadDisabled: boolean
  /** Why the upload is closed (a viewer), as its tooltip. */
  title?: string
  buttonSize?: 'default' | 'toolbar'
}) {
  const tSteps = useTranslations('annualReportSteps')
  const tCommon = useTranslations('common')
  const id = React.useId()
  const fileInput = React.useRef<HTMLInputElement>(null)
  const { documents, failed, uploading, pickedDocumentId } = evidence

  return (
    <div className="space-y-2">
      <Label htmlFor={`${id}-document`}>{tSteps('signature_document_label')}</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Select
          value={pickedDocumentId ?? ''}
          onValueChange={(documentId) => evidence.setReference(documentEvidenceReference(documentId))}
          disabled={!documents || documents.length === 0}
        >
          <SelectTrigger id={`${id}-document`} className="min-w-0 flex-1">
            <SelectValue
              placeholder={
                documents && documents.length === 0 && !failed
                  ? tSteps('signature_document_empty')
                  : tSteps('signature_document_placeholder')
              }
            />
          </SelectTrigger>
          <SelectContent>
            {(documents ?? []).map((document) => (
              <SelectItem key={document.document_id} value={document.document_id}>
                {document.title} ({document.document_date ?? document.created_at.slice(0, 10)})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <input
          ref={fileInput}
          type="file"
          accept={DOCUMENT_UPLOAD_ACCEPT}
          className="hidden"
          onChange={(event) => {
            const input = event.target
            const file = input.files?.[0]
            if (!file) return
            // Cleared once the upload is done, so the same file can be picked again.
            void evidence.upload(file).finally(() => {
              input.value = ''
            })
          }}
        />
        <Button
          type="button"
          variant="outline"
          size={buttonSize}
          className="shrink-0"
          onClick={() => fileInput.current?.click()}
          disabled={uploadDisabled}
          title={title}
          loading={uploading}
        >
          {!uploading && <ArrowUpTrayIcon className="h-4 w-4" />}
          {uploading ? tSteps('signature_document_uploading') : tSteps('signature_document_upload')}
        </Button>
      </div>
      {failed && (
        <p className="text-xs leading-5 text-muted-foreground">
          {tSteps('signature_document_load_failed')}{' '}
          <button type="button" className={TEXT_LINK_CLASS} onClick={evidence.retry}>
            {tCommon('retry')}
          </button>
        </p>
      )}
      <p className="text-xs leading-5 text-muted-foreground">{tSteps('signature_document_help')}</p>
      <Label htmlFor={`${id}-reference`} className="text-xs text-muted-foreground">
        {tSteps('signature_reference_label')}
      </Label>
      {/* A picked document shows in the picker; this field is for a reference of one's own. */}
      <Input
        id={`${id}-reference`}
        value={pickedDocumentId ? '' : evidence.reference}
        onChange={(event) => evidence.setReference(event.target.value)}
        placeholder="archive:AR-2026-001"
        maxLength={128}
        autoComplete="off"
      />
    </div>
  )
}

export interface MarkSignedByHandInput {
  periodId: string
  signatureId: string
  /** The locked version (ready_for_signature) the signature is for. */
  versionId: string
  method: HandSigningMethod
  reference: string
  /** The signing day, YYYY-MM-DD: sent as noon local time that day. */
  date: string
}

/**
 * Marks one slot signed with evidence recorded by hand: the PATCH the
 * one-page view's "Markera som signerad" sends. Says what went wrong in a
 * toast and answers null; answers the signed slot otherwise, with a toast
 * unless `quiet` (a caller recording several slots says it once).
 */
export function useMarkSignedByHand(): (
  input: MarkSignedByHandInput,
  options?: { quiet?: boolean },
) => Promise<SignatureRequest | null> {
  const tSteps = useTranslations('annualReportSteps')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  return React.useCallback(
    async (input, { quiet = false } = {}) => {
      if (!input.versionId || !SIGNATURE_EVIDENCE_REFERENCE_PATTERN.test(input.reference.trim()) || !input.date) {
        toast({
          title: tSteps('signature_evidence_missing'),
          description: tSteps('signature_evidence_hint'),
          variant: 'destructive',
        })
        return null
      }
      try {
        const res = await fetch(
          `/api/bookkeeping/fiscal-periods/${input.periodId}/arsredovisning/signatures/${input.signatureId}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              status: 'signed',
              annual_report_version_id: input.versionId,
              signing_method: input.method,
              evidence_reference: input.reference.trim(),
              signed_at: new Date(`${input.date}T12:00:00`).toISOString(),
            }),
          },
        )
        const body = await res.json()
        if (!res.ok) {
          toast({
            title: tSteps('signature_mark_error'),
            description: getErrorMessage(body?.error, { locale }),
            variant: 'destructive',
          })
          return null
        }
        if (!quiet) toast({ title: tSteps('signature_marked') })
        return body.data as SignatureRequest
      } catch (err) {
        toast({
          title: tSteps('signature_mark_error'),
          description: err instanceof Error ? getErrorMessage(err, { locale }) : tSteps('signature_mark_unknown'),
          variant: 'destructive',
        })
        return null
      }
    },
    [locale, tSteps, toast],
  )
}
