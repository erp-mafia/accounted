import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readFormOr400 } from '@/lib/api/read-form'
import { correctionsOf } from '@/lib/core/bookkeeping/correction-chain'
import { computeSHA256, uploadDocument, validateDocumentFile } from '@/lib/core/documents/document-service'
import { uploadedFileType } from '@/lib/documents/uploaded-file-type'
import { readUploadedFile } from '@/lib/core/documents/staged-upload'
import {
  keyAfterStrikes,
  planPermitsAttach,
  sameBytesOnVoucher,
  UNDERLAG_FILENAME_RULE_ID,
  underlagHeldElsewhere,
  underlagHeldElsewhereMessages,
  underlagStruckHereMessages,
  type UnderlagHeldElsewhere,
} from '@/lib/documents/underlag-import'
import { uploadedFileBaseName } from '@/lib/documents/upload-file-name'
import { fetchOtherParts, voucherLabel, vouchersById, type VoucherRow } from '@/lib/documents/voucher-ref-resolver'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponseFromCode, isPeriodLockRefusal } from '@/lib/errors/get-structured-error'
import { linkBasisColumns } from '@/lib/links/stamp'
import { refusedByCompanyContext } from '@/lib/company/company-context-refusal'

const AttachFieldsSchema = z.object({
  journal_entry_id: z.string().uuid(),
  /**
   * The fiscal year the user reviewed this batch against, echoed back from the
   * plan. Required, and checked against the target's own year on every request
   * including overrides: it is the only thing that makes the year enforceable
   * server-side. Deriving it from the target instead would be tautological, an
   * entry is by construction inside its own period, and that is precisely the
   * hole that let a 2023 receipt land on a 2025 verifikat.
   */
  fiscal_period_id: z.string().uuid(),
  /**
   * Set ONLY when the user resolved this file by hand because its filename
   * carries no usable reference, or found the wrong verifikat. Honored
   * server-side ONLY for filenames a person may place (can_place_by_hand): one
   * the resolver places on its own must land where it points, override or not.
   * Company ownership, the year assertion and the period lock are always
   * enforced.
   *
   * Choosing among candidates the server itself proposed is NOT an override:
   * those targets pass the check already, and flagging them would switch the
   * guard off on exactly the ambiguous rows it exists for.
   */
  override: z.boolean(),
  /**
   * The other verifikat the preview said the file goes on: the parts of the
   * target's voucher (other_parts). The file is linked to them too, so the run
   * must find exactly the ones the user approved.
   */
  other_part_ids: z.array(z.string().uuid()),
})

/**
 * POST /api/import/documents/attach: archive one underlag file and link it to a
 * migrated verifikat.
 *
 * multipart/form-data:
 *   file:              the underlag, or upload_id + file_name + mime_type for
 *                      one sent straight to Storage first (staged-upload.ts)
 *   journal_entry_id:  the target the user approved in the preview
 *   fiscal_period_id:  the year the plan was built against (echoed back)
 *   override:          'true' when the target was chosen by hand
 *   other_part_id:     each other part of the target's voucher the preview named
 *
 * One file per request on purpose: a folder migration is hundreds of files, the
 * browser streams them one at a time with visible progress, and a failure on
 * file 200 leaves the first 199 correctly attached instead of rolling back work
 * that is legally irreversible anyway.
 *
 * Idempotent per (verifikat, content): re-running the same import converges on
 * the same document row rather than archiving duplicates, via the deterministic
 * document id that `idempotency_key` reserves.
 *
 * A voucher the SIE import booked as one verifikat per month gets the file on
 * every part the user approved: the target carries the number, the others name
 * it in their text (fetchOtherParts). A run that stops between them answers
 * UNDERLAG_PARTS_INCOMPLETE and is completed by the next, also when one has
 * been corrected since and its underlag went along to the correction.
 * `struck_on` in the answer names the parts it was not linked to, because a
 * person has struck that link.
 *
 * Bytes that are already underlag on another verifikat are refused with
 * UNDERLAG_ALREADY_ELSEWHERE naming it (underlagHeldElsewhere), unless both
 * copies are the old system's own export of one file to several verifikat.
 */
export const POST = withRouteContext(
  'import.documents.attach',
  async (request, ctx) => {
    const { user, supabase, companyId, log, requestId } = ctx

    const read = await readFormOr400(request, log, requestId)
    if (!read.ok) return read.response
    const formData = read.form
    const uploaded = await readUploadedFile(formData, companyId, user.id)
    if (!uploaded.ok) {
      return errorResponseFromCode(uploaded.code, log, { requestId })
    }
    const file = uploaded.file

    // The multipart `filename` is not `File.name`. For a folder selection
    // Chrome writes the relative path (`2026/06/Leverantörsfakturor/A166_x.pdf`)
    // while the preview the user approved was built from `File.name`
    // (`A166_x.pdf`). Every use below, the resolver check and the archived
    // name alike, must see the name the user reviewed, so it is normalized
    // once, here, at the boundary.
    const fileName = uploadedFileBaseName(file.name)

    const fields = AttachFieldsSchema.safeParse({
      journal_entry_id: formData.get('journal_entry_id'),
      fiscal_period_id: formData.get('fiscal_period_id'),
      override: formData.get('override') === 'true',
      other_part_ids: formData.getAll('other_part_id'),
    })
    if (!fields.success) {
      return errorResponseFromCode('VALIDATION_ERROR', log, {
        requestId,
        details: {
          issues: fields.error.issues.map((i) => ({
            field: i.path.join('.'),
            reason: i.message,
          })),
        },
      })
    }
    const {
      journal_entry_id: journalEntryId,
      fiscal_period_id: fiscalPeriodId,
      override,
      other_part_ids: approvedParts,
    } = fields.data

    const type = await uploadedFileType(file)
    const validationError = validateDocumentFile({ size: file.size, type })
    if (validationError) {
      const code = /storlek|stor|MB/i.test(validationError)
        ? 'DOC_UPLOAD_TOO_LARGE'
        : 'DOC_UPLOAD_UNSUPPORTED_TYPE'
      return errorResponseFromCode(code, log, {
        requestId,
        details: { reason: validationError, sizeBytes: file.size, mimeType: type },
      })
    }

    const opLog = log.child({
      filename: fileName,
      journalEntryId,
      // Kept only when the browser sent something else, so a refusal can be
      // read against exactly what arrived on the wire.
      ...(file.name !== fileName ? { uploadedAs: file.name } : {}),
    })

    // Tenant check first and explicitly: RLS covers the cookie session, but the
    // link is irreversible, so the route never takes the client's word for which
    // company an entry belongs to.
    const { data: [entry], error: entryError } = await vouchersById(supabase, companyId!, [journalEntryId])

    if (entryError) {
      opLog.error('underlag attach target lookup failed', entryError)
      return errorResponseFromCode('DOC_LINK_FAILED', opLog, { requestId })
    }
    if (!entry) {
      return errorResponseFromCode('DOC_LINK_ENTRY_NOT_FOUND', opLog, { requestId })
    }

    // Underlag references a verifikation (BFL 5 kap 6-7 §), so the target must
    // BE one: posted, or reversed (a storno'd original keeps its underlag). The
    // SIE import posts entries inside its own transaction, so a draft here
    // should be unreachable, but this route writes irreversible links and does
    // not lean on an invariant enforced in another file.
    if (entry.status !== 'posted' && entry.status !== 'reversed') {
      opLog.warn('underlag attach refused: target entry is not posted', {
        entryStatus: entry.status,
      })
      return errorResponseFromCode('UNDERLAG_ENTRY_NOT_POSTED', opLog, { requestId })
    }

    // The batch declared a fiscal year and the user reviewed the plan against
    // it. The target must actually be in that year. Enforced FIRST and
    // unconditionally, overrides included: a hand-resolved filename is a
    // statement about which verifikat, never about which year, and this is the
    // only check that makes the declared year mean anything on the server.
    if (entry.fiscal_period_id !== fiscalPeriodId) {
      opLog.warn('underlag attach refused: target sits in a different fiscal year', {
        declaredFiscalPeriodId: fiscalPeriodId,
        entryFiscalPeriodId: entry.fiscal_period_id,
      })
      return errorResponseFromCode('UNDERLAG_PERIOD_MISMATCH', opLog, { requestId })
    }

    // The file must additionally land where the preview said it would. A stale
    // plan in the browser (the user re-imported SIE in another tab, say) would
    // otherwise scatter underlag across the wrong verifikat. The resolver runs
    // on EVERY request: an override only relaxes it for filenames it leaves to
    // a person, never for one it places elsewhere on its own.
    if (!override && entry.source_voucher_number == null) {
      // Not a SIE-migrated verifikat, so no filename can ever resolve to it.
      // Say that plainly instead of reporting a mismatch the user can't fix.
      return errorResponseFromCode('UNDERLAG_ENTRY_NOT_MIGRATED', opLog, { requestId })
    }
    const permitted = await planPermitsAttach(
      supabase,
      companyId!,
      fileName,
      journalEntryId,
      fiscalPeriodId,
      override,
    )
    if (!permitted) {
      opLog.warn('underlag attach refused: filename does not resolve to the target', { override })
      return errorResponseFromCode('UNDERLAG_REF_MISMATCH', opLog, { requestId })
    }

    // The plan saw only the name. The bytes may already be underlag on another
    // verifikat: a folder with files from two fiscal years resolves another
    // year's A31 to this year's, and a supplier invoice number reads as a
    // voucher number. Where the bytes already sit outranks the name, and the
    // link this route writes can never be moved.
    let buffer: ArrayBuffer
    let sha256Hash: string
    let otherParts: VoucherRow[]
    let corrections = new Map<string, string[]>()
    let heldElsewhere: UnderlagHeldElsewhere | null
    let onTarget: Awaited<ReturnType<typeof sameBytesOnVoucher>>
    const sameBytesOn = (voucherId: string) =>
      sameBytesOnVoucher(supabase, companyId!, voucherId, sha256Hash, corrections.get(voucherId))
    try {
      buffer = await file.arrayBuffer()
      sha256Hash = await computeSHA256(buffer)
      otherParts = (await fetchOtherParts(supabase, companyId!, [entry])).get(entry.id)?.parts ?? []
      if (otherParts.length > 0) corrections = await correctionsOf(supabase, companyId!, [entry, ...otherParts])
      heldElsewhere = await underlagHeldElsewhere(supabase, companyId!, sha256Hash, entry, {
        filename: override ? null : fileName,
        sameVoucher: [...otherParts.map((part) => part.id), ...[...corrections.values()].flat()],
      })
      onTarget = await sameBytesOn(journalEntryId)
    } catch (err) {
      opLog.error('underlag attach content lookup failed', err as Error)
      return errorResponseFromCode('DOC_LINK_FAILED', opLog, { requestId })
    }
    // A part deleted since the preview, or a tab from before the parts were
    // shown: nothing is linked that nobody approved.
    if (approvedParts.length !== otherParts.length || otherParts.some((part) => !approvedParts.includes(part.id))) {
      opLog.warn('underlag attach refused: the voucher has other parts than the preview showed', { override })
      return errorResponseFromCode('UNDERLAG_PARTS_CHANGED', opLog, { requestId })
    }
    if (heldElsewhere) {
      opLog.warn('underlag attach refused: the file is already underlag on another verifikat', {
        override,
        heldOnJournalEntryId: heldElsewhere.journal_entry_id,
      })
      const messages = underlagHeldElsewhereMessages(heldElsewhere, entry)
      return errorResponseFromCode('UNDERLAG_ALREADY_ELSEWHERE', opLog, {
        requestId,
        messageSv: messages.message_sv,
        messageEn: messages.message_en,
        details: heldElsewhere,
      })
    }
    // A re-run, or a file put there another way: it is attached already.
    if (onTarget.live && otherParts.length === 0) return NextResponse.json({ data: onTarget.live })
    // A person struck these bytes from this verifikat. A filename does not
    // bring them back; only a person placing the file there by hand does.
    if (!onTarget.live && onTarget.struckIds.length > 0 && !override) {
      opLog.warn('underlag attach refused: the link was struck on this verifikat')
      const messages = underlagStruckHereMessages(entry)
      return errorResponseFromCode('DOC_STRIKE_ALREADY_STRUCK', opLog, {
        requestId,
        messageSv: messages.message_sv,
        messageEn: messages.message_en,
      })
    }

    const attachTo = (entryId: string, struckIds: string[]) =>
      uploadDocument(
        supabase,
        user.id,
        companyId!,
        { name: fileName, buffer, type },
        {
          upload_source: 'file_upload',
          journal_entry_id: entryId,
          // The old system's file name points at the migrated verifikat; a
          // file the person placed by hand (override) is their confirmation.
          linkBasis: override
            ? linkBasisColumns('user_confirmed')
            : linkBasisColumns('import_carried_over', { rule_id: UNDERLAG_FILENAME_RULE_ID, reference: fileName.slice(0, 200) }),
          // The file lands on a posted verifikat by construction, so the
          // booking is already known and a model pass per file buys nothing.
          // Run inline through document.uploaded (the bus awaits its
          // handlers), that pass was the bulk of a 10-minute foreground wait
          // on a few hundred migrated files (#2188). Same opt-out as the
          // provider underlag sweep (#1783), for the same reason.
          extractionOwner: 'none',
          // Scope the deterministic id to the target verifikat: one file the
          // export lists under several verifikat backs each of them, so
          // content alone must not dedupe across them.
          idempotency_key: keyAfterStrikes(entryId, struckIds),
        },
      )

    let onFirst = false
    try {
      const document = onTarget.live ?? (await attachTo(journalEntryId, onTarget.struckIds))
      onFirst = true
      const struckOn: string[] = []
      for (const part of otherParts) {
        const there = await sameBytesOn(part.id)
        if (there.live) continue
        // As on the target: only a person placing the file by hand brings a struck link back.
        if (there.struckIds.length > 0 && !override) struckOn.push(voucherLabel(part) ?? '-')
        else await attachTo(part.id, there.struckIds)
      }

      return NextResponse.json({ data: document, ...(struckOn.length > 0 ? { struck_on: struckOn } : {}) })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown'

      // The database refused the session, not the file: its active company
      // was switched in another tab after the door let this request in. The
      // wizard stops at this answer as at the door's own refusal.
      if (refusedByCompanyContext(err)) {
        opLog.warn('underlag attach refused: the session may no longer write in this company')
        return errorResponseFromCode('ACTIVE_COMPANY_CHANGED', opLog, { requestId })
      }

      // enforce_period_lock_documents: a migrated year is often closed by the
      // time the receipts arrive, and the trigger blocks the link outright.
      // The registry message carries the reason and the way forward in full.
      if (isPeriodLockRefusal(err)) {
        return errorResponseFromCode('DOC_UPLOAD_PERIOD_LOCKED', opLog, { requestId })
      }
      if (/kunde inte verifieras|matchar inte den angivna filtypen/i.test(message)) {
        opLog.warn('underlag attach rejected by content validation', { reason: message })
        return errorResponseFromCode('DOC_UPLOAD_INVALID_CONTENT', opLog, {
          requestId,
          details: { reason: getErrorMessage(err) },
        })
      }

      opLog.error('underlag attach failed', err as Error, { onFirst })
      return errorResponseFromCode(onFirst ? 'UNDERLAG_PARTS_INCOMPLETE' : 'DOC_UPLOAD_STORAGE_FAILED', opLog, { requestId })
    }
  },
  { requireWrite: true },
)
