import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const FORM = fs.readFileSync(path.resolve(__dirname, '../JournalEntryForm.tsx'), 'utf8')
const DIALOG = fs.readFileSync(path.resolve(__dirname, '../NewJournalEntryDialog.tsx'), 'utf8')

/**
 * Nytt verifikat, and a copied one, took underlag only as a new upload: a
 * document already in the inbox had to be uploaded again, or attached from
 * the verifikat afterwards. The form now offers the inbox the way a bank-row
 * booking does, holds the picks until the verifikat exists and links them
 * with the uploads. The repo does not render components in tests, so the
 * wiring is pinned in the source, as the sibling dialog tests do; the link
 * order itself is tested in review-underlag.test.ts.
 */
describe('JournalEntryForm: Välj från Inkorgen', () => {
  it('opens the inbox picker in select mode, so nothing links before the verifikat exists', () => {
    const picker = FORM.slice(FORM.indexOf('<InboxDocumentPicker'))
    expect(picker).toContain('onSelect=')
    expect(picker.slice(0, picker.indexOf('/>'))).not.toContain('journalEntryId')
  })

  it('links the picks with the uploads, each with its inbox item', () => {
    expect(FORM).toContain('underlagLinkTargets({ files: uploadedFiles, inboxDocs: pickedInboxDocs })')
  })

  it('counts a pick as underlag: no "Bokför utan underlag" step and no "Inget underlag krävs" offer with one picked', () => {
    expect(FORM).toContain('uploadedFiles.filter((f) => f.status === \'uploaded\').length + pickedInboxDocs.length')
    expect(FORM).toMatch(/NEEDS_DOC\.has\(effectiveSourceType\) &&\s+attachedUnderlagCount === 0/)
    expect(FORM).toContain('if (!embedded && !bare && attachedUnderlagCount === 0) {')
    expect(FORM).not.toMatch(/uploadedFiles\.some\(\(f\) => f\.status === 'uploaded'\)/)
  })

  it('keeps a pick that failed to link and clears the rest, as for uploads', () => {
    expect(FORM).toContain('setPickedInboxDocs((prev) => prev.filter((d) => failedIds.has(d.document_id)))')
  })

  it('shows a pick beside the konteringsrader in the dialog', () => {
    expect(DIALOG).toContain('onPickedInboxDocsChange={setPickedInboxDocs}')
    expect(DIALOG).toContain('viewableUnderlag(uploadedFiles, pickedInboxDocs)')
  })
})
