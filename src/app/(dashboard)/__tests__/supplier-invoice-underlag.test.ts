/**
 * A paper invoice photographed page by page arrives as several documents:
 * the invoice is registered from the first, and the later pages are linked
 * to its registration verifikat. The supplier invoice page showed only the
 * invoice's own file, so whoever opened the invoice saw page one. It now
 * lists every underlag on the registration verifikat with the verifikat
 * page's own list (JournalEntryAttachments), whose "Välj från inkorgen" and
 * "Lägg till underlag" link through the same doors as there. Components are
 * not rendered in this suite (vitest runs in `node`), so the wiring is
 * pinned on the page source and the copy on the message files.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const page = fs.readFileSync(path.resolve(__dirname, '../supplier-invoices/[id]/page.tsx'), 'utf8')
const section = page.slice(
  page.indexOf('function RegistrationUnderlag('),
  page.indexOf('export default function SupplierInvoiceDetailPage('),
)

describe('supplier invoice page lists every underlag of its registration verifikat', () => {
  it('reuses the verifikat page list, not a list of its own', () => {
    expect(page).toContain("import JournalEntryAttachments from '@/components/bookkeeping/JournalEntryAttachments'")
    expect(section).toContain('<JournalEntryAttachments journalEntryId={journalEntryId}')
    expect(section).toContain('variant="section"')
  })

  it('reads the registration verifikat, keyed by it, and only when the invoice has one', () => {
    const at = page.indexOf('<RegistrationUnderlag')
    expect(at).toBeGreaterThan(-1)
    const guard = page.lastIndexOf('{invoice.registration_journal_entry_id && (', at)
    expect(guard).toBeGreaterThan(-1)
    expect(at - guard).toBeLessThan(80)
    const element = page.slice(at, page.indexOf('/>', at))
    expect(element).toContain('key={invoice.registration_journal_entry_id}')
    expect(element).toContain('journalEntryId={invoice.registration_journal_entry_id}')
  })

  it('shows the invoice above the list: its own file, or the one its registration verifikat holds', () => {
    const own = page.indexOf('<ReceivedInvoiceDocument documentId={underlagDocumentId}')
    expect(own).toBeGreaterThan(-1)
    expect(own).toBeLessThan(page.indexOf('<RegistrationUnderlag'))
    // The preview, the header's eye and "Underlag bifogat" speak of one file.
    expect(page).toContain('<DocumentViewButton documentId={underlagDocumentId}')
    expect(page.match(/\{underlagDocumentId && \(/g)).toHaveLength(3)
    expect(page).not.toContain('{invoice.document_id && (')
    const definition = page.slice(page.indexOf('const underlagDocumentId ='), page.indexOf('const canAttachUnderlag ='))
    expect(definition).toMatch(/invoice\.document_id \?\? .*\.underlag_document_id \?\? null/)
  })

  it('calls the file the supplier\'s invoice only when it is attached as that', () => {
    expect(page).toContain("invoice.document_id ? t('document_attached') : t('document_on_voucher')")
  })

  it('reads the invoice again after a change in the list, so the file above follows it', () => {
    expect(section).toContain('if (openedRef.current) onChanged()')
    expect(page).toContain('onChanged={() => void fetchInvoice()}')
  })

  it('counts what the list counts', () => {
    expect(section).toContain('setCount(next)')
    expect(section).toContain('onCountChange={handleRead}')
    expect(section).toContain("t('underlag_count', { count })")
  })
})

describe('underlag copy', () => {
  it.each([
    ['sv', sv.supplier_invoice_detail],
    ['en', en.supplier_invoice_detail],
  ] as const)('%s has the title and the count', (_locale, messages) => {
    expect(typeof messages.underlag_title).toBe('string')
    expect(messages.underlag_count).toContain('{count}')
    expect(`${messages.underlag_title} ${messages.underlag_count}`).not.toMatch(/[–—]/)
  })
})
