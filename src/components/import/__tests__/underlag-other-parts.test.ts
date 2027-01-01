import { createElement } from 'react'
import { useTranslations } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import type { UnderlagPlanCandidate } from '@/lib/documents/underlag-import'
import { attachedOutcome, attachForm, attachSummary, PartsHints, TargetCell } from '../UnderlagImportWizard'

type CellProps = Parameters<typeof TargetCell>[0]
type T = CellProps['t']

const candidate = (label: string, parts: string[] = [], notFound = 0): UnderlagPlanCandidate => ({
  journal_entry_id: `id-${label}`, voucher_label: label, source_voucher_label: label, entry_date: '2024-05-31', description: null, period_locked: false,
  ...(parts.length ? { other_parts: parts.map((part) => ({ journal_entry_id: `id-${part}`, voucher_label: part, entry_date: '2024-06-01' })) } : {}),
  ...(notFound ? { parts_not_found: notFound } : {}),
})

function Cell({ candidates }: { candidates: UnderlagPlanCandidate[] }) {
  const row = { candidates, status: candidates.length > 1 ? 'ambiguous' : 'matched', placing: false, can_place_by_hand: false, targetId: null }
  return createElement(TargetCell, {
    row: row as unknown as CellProps['row'], running: false, onPick: vi.fn(), onPlace: vi.fn(), onPlaceCancel: vi.fn(),
    onManualRefChange: vi.fn(), onManualRefSubmit: vi.fn(), t: useTranslations('import') as unknown as T,
  })
}
const cell = (locale: 'sv' | 'en', ...candidates: UnderlagPlanCandidate[]) => visibleText(renderInLocale(createElement(Cell, { candidates }), locale))

/** What `say` makes of the wizard's own texts. */
function said(locale: 'sv' | 'en', say: (t: T) => string | undefined): string {
  const Text = () => createElement('p', null, say(useTranslations('import') as unknown as T))
  return visibleText(renderInLocale(createElement(Text), locale)).join(' ')
}

// The link cannot be moved afterwards, so the row says every verifikat the file will be on before it is approved.
describe('underlag review: a voucher the import booked as one verifikat per month', () => {
  it('names the other parts beside the verifikat the filename found', () => {
    expect(cell('sv', candidate('TP1', ['TP9']))).toEqual(['TP1', '2024-05-31', 'även TP9'])
    expect(cell('en', candidate('TP1', ['TP9', 'TP10']))).toEqual(['TP1', '2024-05-31', 'also TP9, TP10'])
    expect(cell('sv', candidate('TP1'))).toEqual(['TP1', '2024-05-31'])
  })

  it('names the first three of many and counts the rest', () => {
    const year = Array.from({ length: 11 }, (_, index) => `TP${index + 9}`)
    expect(cell('sv', candidate('TP1', year))).toContain('även TP9, TP10, TP11 och 8 till')
    expect(cell('en', candidate('TP1', year))).toContain('also TP9, TP10, TP11 and 8 more')
  })

  it('says how many parts the file does not reach', () => {
    expect(cell('sv', candidate('TP1', ['TP9'], 1))).toEqual(['TP1', '2024-05-31', 'även TP9, 1 del hittades inte'])
    expect(cell('sv', candidate('TP1', [], 2))).toEqual(['TP1', '2024-05-31', '2 delar hittades inte'])
    expect(cell('en', candidate('TP1', [], 1))).toEqual(['TP1', '2024-05-31', '1 part was not found'])
  })

  it('names them in the list a person picks from', () => {
    expect(cell('sv', candidate('TP1', ['TP9'], 1), candidate('TP2')).join(' ')).toContain('TP1 2024-05-31 även TP9, 1 del hittades inte')
  })

  it('explains what a row says, and only that', () => {
    const hints = (...candidates: UnderlagPlanCandidate[]) =>
      visibleText(renderInLocale(createElement(PartsHints, { rows: [{ candidates: [candidate('TP3')] }, { candidates }] }), 'sv'))
    expect(hints(candidate('TP1'))).toEqual([])
    expect(hints(candidate('TP1', ['TP9']))).toEqual([expect.stringMatching(/^Där det står även .* till varje verifikat på raden\. Har den strukits .* skrivit in verifikatnumret själv\.$/)])
    // A document added by hand first would make the file another verifikat's, and stop the row.
    expect(hints(candidate('TP1', [], 1))).toEqual([expect.stringMatching(/^En del som inte hittades .* Koppla underlagen först\. .* väljer Lägg till underlag\.$/)])
    expect(hints(candidate('TP1', ['TP9'], 1))).toHaveLength(2)
  })

  it('says before the run that the file goes on every verifikat of the row, when one is in parts', () => {
    const body = (locale: 'sv' | 'en', inParts: boolean) =>
      said(locale, (t) => t('underlag_confirm_body', { count: 1, year: '2024', inParts: String(inParts) }))
    expect(body('sv', true)).toBe('1 fil arkiveras och kopplas till sitt verifikat i 2024. Där verifikatet är uppdelat per månad kopplas filen till varje verifikat på raden. ' +
      'Har den strukits från ett av dem kopplas den bara dit igen om du har skrivit in verifikatnumret själv. ' +
      'En koppling till ett bokfört verifikat är räkenskapsinformation och går inte att flytta i efterhand.')
    expect(body('sv', false)).toBe('1 fil arkiveras och kopplas till sitt verifikat i 2024. ' +
      'En koppling till ett bokfört verifikat är räkenskapsinformation och går inte att flytta i efterhand.')
    expect(body('en', true)).toContain('in 2024. Where the voucher is split by month, the file goes on every verifikat on the row. ' +
      'If it was struck from one of them, it goes back there only if you typed the voucher number yourself. A link')
  })
})

describe('underlag run: a voucher the import booked as one verifikat per month', () => {
  const row = { file_name: 'TP1.pdf', candidates: [candidate('TP1', ['TP9', 'TP10']), candidate('TP2', ['TP11'], 1), candidate('TP3')], manual: false }
  const sent = (target: string, manual = false) => [...attachForm({ ...row, targetId: `id-${target}`, manual }, 'year-2024').entries()]

  it('sends the verifikat its row named, those of the chosen one alone', () => {
    expect(sent('TP1')).toEqual([['journal_entry_id', 'id-TP1'], ['fiscal_period_id', 'year-2024'], ['other_part_id', 'id-TP9'], ['other_part_id', 'id-TP10']])
    expect(sent('TP2', true)).toEqual([['journal_entry_id', 'id-TP2'], ['fiscal_period_id', 'year-2024'], ['override', 'true'], ['other_part_id', 'id-TP11']])
    expect(sent('TP3')).toEqual([['journal_entry_id', 'id-TP3'], ['fiscal_period_id', 'year-2024']])
  })

  it('counts the file as attached and says which part it is not on', () => {
    const outcome = (target: string, struckOn: string[] = []) =>
      said('sv', (t) => JSON.stringify(attachedOutcome({ ...row, targetId: `id-${target}` }, struckOn, t))).replace(/&quot;/g, '"')
    expect(JSON.parse(outcome('TP1'))).toEqual({ file_name: 'TP1.pdf', ok: true })
    expect(JSON.parse(outcome('TP1', ['TP9']))).toEqual({ file_name: 'TP1.pdf', ok: true, message: 'Kopplad, men inte till TP9: den kopplingen är struken.' })
    expect(JSON.parse(outcome('TP1', ['TP9', 'TP10'])).message).toBe('Kopplad, men inte till TP9, TP10: de kopplingarna är strukna.')
    expect(JSON.parse(outcome('TP2'))).toEqual({ file_name: 'TP1.pdf', ok: true,
      message: 'Kopplad, men 1 del av verifikatet hittades inte. Finns den kvar öppnar du den och väljer Lägg till underlag.' })
    expect(attachSummary([JSON.parse(outcome('TP2'))])).toMatchObject({ linked: 1, failed: 0 })
  })
})
