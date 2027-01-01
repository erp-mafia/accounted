import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The doors that offer a correction ask correctionPaths
 * (lib/core/bookkeeping/correction-paths.ts) which paths apply, and offer
 * only those: the verifikat page's Rätta menu and the verifikat list's row.
 * The repo does not render components in tests, so the wiring is pinned in
 * the source.
 */
const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const PAGE = read('../../../app/(dashboard)/bookkeeping/[id]/page.tsx')
const LIST = read('../JournalEntryList.tsx')
const PAIRS = read('../../reconciliation/ReconciliationPairs.tsx')
const METADATA_DIALOG = read('../CorrectMetadataDialog.tsx')

describe('the verifikat page Rätta menu', () => {
  it('asks correctionPaths with the chain and the period verdict', () => {
    expect(PAGE).toContain('correctionPaths({')
    expect(PAGE).toContain('stornoed: stornoedInLaterPeriod,')
  })

  it('renders each path only where it applies, with no state that disables a refused path instead', () => {
    for (const rendered of ["paths.inline.includes('strike_lines')", "paths.inline.includes('correct_metadata')", "paths.storno.includes('correct_lines')", "paths.storno.includes('correct_date')", "paths.storno.includes('reverse')"]) {
      expect(PAGE).toContain(rendered)
    }
    expect(PAGE).not.toContain('disabled={!canWrite || yearClosed}')
    expect(PAGE).not.toContain('correctLinesBlocked')
  })

  // The verifikat a booked transition to K3 was posted with keeps its lines
  // and its date and is never deleted: the chain route reads the pointer
  // (k3TransitionRecordsVoucher), and the page offers its text and the
  // storno, says why, and offers no Radera.
  it("offers the K3 transition's verifikat no line rättelse, no new date and no Radera, and says why", () => {
    expect(PAGE).toContain('setK3TransitionVoucher(data.k3_transition_voucher === true)')
    expect(PAGE).toMatch(/correctionPaths\(\{[^}]*\n {4}k3TransitionVoucher,\n {2}\}\)/)
    expect(PAGE).toContain("k3TransitionVoucher && paths.storno.includes('reverse')")
    expect(PAGE).toContain("t('correct_menu_k3_transition')")
    expect(PAGE).toContain('const showDelete = deleteOffered && !deleteBlock && !k3TransitionVoucher')
    expect(PAGE).toContain("t('delete_blocked_k3_transition')")
    expect(PAGE).toContain('k3TransitionVoucher={k3TransitionVoucher}')
    expect(METADATA_DIALOG).toContain("includes(entry.source_type) || k3TransitionVoucher}")
    expect(METADATA_DIALOG).toContain("t('correct_metadata_date_k3_transition')")
  })

  // A currency revaluation keeps its two storno copies out of the menu and
  // says why, beside the Återför.
  it('tells correctionPaths a currency revaluation from its återföring, and says why it has only Återför', () => {
    expect(PAGE).toMatch(/correctionPaths\(\{[^}]*\n {4}source_id: entry\.source_id,/)
    expect(PAGE).toContain("isCurrencyRevaluation(entry) && paths.storno.includes('reverse')")
    expect(PAGE).toContain("t('correct_menu_currency_revaluation')")
    expect(LIST).toMatch(/correctionPaths\(\{[^}]*\n\s*source_id: entry\.source_id,/)
  })
})

describe('the verifikat list row', () => {
  it('waits for the period verdict of the open row and leads with the path that applies', () => {
    expect(LIST).toContain("canWrite && entry.status === 'posted' && expandedPeriod && (() => {")
    expect(LIST).toContain('const lead = leadingCorrectionPath(paths)')
    expect(LIST).toContain("lead === 'strike_lines'")
    expect(LIST).toContain("lead === 'correct_lines'")
    expect(LIST).toContain("paths.storno.includes('reverse')")
  })

  // The list response names the K3 transition's verifikat when the page
  // holds it (k3TransitionVoucherAmong): its row leads with the text, not
  // Stryk rader, offers Återför and no ändringsverifikat in an open period,
  // and its Ändra text eller datum keeps the date, as on the verifikat page.
  it("asks correctionPaths about the K3 transition's verifikat and keeps its date in the text dialog", () => {
    expect(LIST).toContain("if (typeof k3_transition_voucher_id === 'string') carriedK3TransitionVoucher = k3_transition_voucher_id")
    expect(LIST).toContain('setK3TransitionVoucherId(carriedK3TransitionVoucher)')
    expect(LIST).toMatch(/correctionPaths\(\{[^}]*\n\s*k3TransitionVoucher: entry\.id === k3TransitionVoucherId,\n\s*\}\)/)
    expect(LIST).toContain('k3TransitionVoucher={metadataEntry.id === k3TransitionVoucherId}')
  })
})

describe("Avstämning's Bokför on a bank row", () => {
  it('opens the booking screen where it is switched on', () => {
    expect(PAIRS).toContain('bankRowBookHref(item.item_id, bookingScreen)')
    expect(PAIRS).not.toContain('`/transactions?highlight=${item.item_id}`')
  })
})
