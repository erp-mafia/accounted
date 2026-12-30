import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A picked file is read before it is judged. Until then nothing says it is on
 * its way but the mark the page sets first: without it an invoice is sent, or a
 * form saved, without the file the person just picked.
 */
describe('a picked file is marked as on its way before it is read', () => {
  it.each([
    ['bookkeeping/DocumentUploadZone.tsx', 'onFilesChange(addUploads(rows))', 'await withContentType(row.file)'],
    ['invoices/InvoiceAttachmentsSection.tsx', '...picked.map(', 'await withContentType(file)'],
    ['invoices/InvoiceUnderlagSection.tsx', '...picked.map(', 'await withContentType(file)'],
    ['supplier-invoices/NewSupplierInvoiceForm.tsx', 'setDocumentFiles([row])', 'await withContentType(picked)'],
    ['signing/SigningRequestsHome.tsx', "setUpload({ step: 'uploading', fileName: picked.name })", 'await withContentType(picked)'],
    ['import/UnderlagImportWizard.tsx', 'setIsLoading(true)\n      const files = await filesOfTypes(', 'await filesOfTypes('],
    ['inkorg/UploadButton.tsx', 'setProgress({ done: 0, total: picked.length })', 'await choose(picked)'],
  ])('%s', (file, mark, read) => {
    const source = readFileSync(path.join(__dirname, '..', file), 'utf8')
    expect(source.split(read)).toHaveLength(2)
    expect(source).toContain(mark)
    expect(source.indexOf(mark)).toBeLessThan(source.indexOf(read))
  })

  it('the Inkorg reads a drop inside the queue it shares with the button', () => {
    const source = readFileSync(path.join(__dirname, '../inkorg/InkorgPage.tsx'), 'utf8')
    expect(source).toMatch(/inboxUpload\.upload\(dropped, async \(files\) => \{\s+const split = splitPageDrop\(await Promise\.all\(files\.map\(withContentType\)\)\)/)
  })
})
