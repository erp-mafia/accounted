import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const FORM = read('../JournalEntryForm.tsx')
const TEMPLATE = read('../TemplateBookDialog.tsx')
const SV = JSON.parse(read('../../../messages/sv.json'))
const EN = JSON.parse(read('../../../messages/en.json'))

/**
 * A new verifikat can open on today's date while the sidebar shows another
 * year, and every verifikat gets a form of its own. The repo does not render
 * components in tests, so the source shape is pinned; the rule itself is
 * tested in lib/bookkeeping/__tests__/voucher-date-notice.test.ts.
 */
describe('the date notice on a new verifikat', () => {
  it('holds the date against the year picked in the sidebar, in both dialogs', () => {
    for (const src of [FORM, TEMPLATE]) {
      expect(src).toContain('const { period: workingPeriod } = useFiscalScope()')
      expect(src).toContain('voucherDateNotice({')
      expect(src).toContain("date_other_year'")
    }
  })

  it('shows by the date and in both review steps', () => {
    const at = (marker: string) => {
      const index = FORM.indexOf(marker)
      expect(index).toBeGreaterThan(-1)
      return index
    }
    const review = FORM.slice(at('const reviewPanel = ('), at('const formContent = ('))
    const form = FORM.slice(at('const formContent = ('), at('open={showReview && !bare}'))
    const reviewDialog = FORM.slice(at('open={showReview && !bare}'))
    expect(form).toContain("{dateNotice?.kind === 'other_year' && dateNoticeLine}")
    expect(review).toContain('{dateNoticeLine}')
    expect(reviewDialog).toContain('{dateNoticeLine}')
  })

  it('reads the month before from outside the form, which is a new one for every verifikat', () => {
    expect(FORM).toContain('useState(() => lastPostedMonth(company?.id))')
    const remembered = FORM.indexOf('if (!dateIsStated) rememberPostedMonth(company?.id, entryDate)')
    expect(remembered).toBeGreaterThan(-1)
    expect(remembered).toBeLessThan(FORM.indexOf('await linkUploadedDocuments(journalEntryId)'))
    expect(TEMPLATE).toContain('if (!asDraft) rememberPostedMonth(company?.id, entryDate)')
  })

  it('takes a date handed to the form as stated until it is changed, shown or not', () => {
    expect(FORM).toContain('const dateIsStated = !!initialDate && entryDate === initialDate\n')
  })

  it('never stands in the way of booking', () => {
    const refusal = /const handleReview = \(\) => \{\n\s+if \((.*)\) \{/.exec(FORM)
    expect(refusal).not.toBeNull()
    expect(refusal![1]).not.toContain('dateNotice')
  })

  it('has the sentence in both languages', () => {
    for (const messages of [SV, EN]) {
      expect(messages.journal_form.date_other_year).toContain('{year}')
      expect(messages.journal_form.date_other_year).toContain('{working}')
    }
  })
})
