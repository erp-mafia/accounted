/**
 * Kortköp's page, its expense dialog and the spend settings: wiring that
 * decides what a person sees and confirms. Components are not rendered in
 * this suite (vitest runs in `node`), so the wiring is pinned on the source,
 * as kortkop-book-ready.test.ts does.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (relative: string) => fs.readFileSync(path.resolve(__dirname, relative), 'utf8')
const page = read('../kortkop/page.tsx')
const dialog = read('../../../components/spend/SpendItemDialog.tsx')
const settings = read('../../../components/settings/sections/SpendSettingsContent.tsx')
const connections = read('../../../components/settings/sections/ConnectionsSettingsContent.tsx')
const reasonText = read('../../../components/spend/reason-text.ts')

function slice(source: string, from: string, to: string): string {
  const start = source.indexOf(from)
  expect(start).toBeGreaterThan(-1)
  const end = source.indexOf(to, start + from.length)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('/kortkop, the list', () => {
  it('lets only the newest read write the page: an older answer that comes last is dropped', () => {
    const load = slice(page, 'const load = useCallback(async () => {', '}, [filter, page])')
    expect(load).toContain('const requestId = ++latestLoad.current')
    expect(load).toContain('if (requestId !== latestLoad.current) return')
    expect(load).toContain('if (requestId === latestLoad.current) setLoading(false)')
  })

  it('steps back to the last page with rows when booking emptied the one shown', () => {
    const load = slice(page, 'const load = useCallback(async () => {', '}, [filter, page])')
    expect(load).toContain('if (itemsJson.data.items.length === 0 && page > lastPage)')
    expect(load).toContain('setPage(lastPage)')
  })

  it('shows each amount in its own currency, without "kr" in the row', () => {
    // formatRowAmount keeps a foreign currency's code and leaves out "kr" on a krona row.
    expect(page).toContain('formatRowAmount(item.amount, item.currency)')
    expect(page).not.toMatch(/format(?:Currency|RowAmount)\(item\.amount\)/)
  })

  it('opens every row from the keyboard, not only the ones with a booking button', () => {
    const row = slice(page, '<tr\n                    key={item.id}', '>\n                    <td')
    expect(row).toContain('tabIndex={0}')
    expect(row).toContain("e.key !== 'Enter' && e.key !== ' '")
    expect(row).toContain('setOpenItemId(item.id)')
  })

  it('tells what one connection received even when another failed, on the page and in the settings alike', () => {
    const fetchToast = slice(reasonText, 'export function useSpendFetchToast()', '\n}\n')
    expect(fetchToast).toContain("if (received > 0) toast({ title: t('fetch_done', { count: received }) })")
    expect(fetchToast).toContain("else if (received === 0) toast({ title: t('fetch_nothing') })")
    for (const source of [page, settings]) expect(source).toContain('fetchToast((json.data?.results ?? []) as SpendFetchResultJson[])')
  })
})

describe('the expense dialog', () => {
  it('ties the look a person confirmed to the version shown: a newer one after a 409 needs a new look', () => {
    expect(dialog).toContain('const version = item ? `${item.id}:${item.raw_sha256}` : null')
    expect(dialog).toContain('const acknowledged = version !== null && acknowledgedVersion === version')
    expect(dialog).toContain('setAcknowledgedVersion(v === true ? version : null)')
    expect(dialog).not.toContain('setAcknowledged(')
  })

  it('offers booking only while the server proposes a verifikat or waits for the debit account or the representation inputs', () => {
    expect(dialog).toContain('const proposesEntry = !!detail && (needsDebitAccount || representation !== null || detail.proposal.lines.length > 0)')
    const bookable = slice(dialog, 'const bookable =', '\n  const ')
    expect(bookable).toContain('&& proposesEntry')
  })

  it('books representation only for the head count and meal the proposal shown was read for, and sends the same', () => {
    const shown = slice(dialog, 'const representationShown =', '\n  const ')
    for (const input of ['participants', 'meal_confirmed', 'separate_occasion', 'participant_names']) expect(shown).toContain(`representation.${input}`)
    const canBook = slice(dialog, 'const canBook =', '\n\n')
    expect(canBook).toContain('representation.unnamed === 0 && representation.names_fit && (sameDayCount === 0 || separateOccasion)')
    const body = slice(dialog, 'body: JSON.stringify({', '\n        }),')
    for (const input of ['representation_participants', 'confirm_representation_meal', 'representation_participant_names', 'confirm_separate_occasion']) expect(body).toContain(input)
    // A head count typed fast never shows an older proposal.
    expect(dialog).toContain('if (sequence === latestLoad.current) setDetail(json.data)')
    expect(dialog).toContain("t('representation_same_day'")
    // A booked receipt of the day is named by its voucher; names that do not fit say so.
    expect(dialog).toContain("t('representation_same_day_booked'")
    expect(dialog).toContain("{!representation.names_fit ? <AttnLine>{t('reason_representation_names_too_long')}</AttnLine> : null}")
  })

  it('reads the expense again after a refused booking: a 409, or a representation input the booking found missing', () => {
    expect(dialog).toContain('if (res.status === 409 || REPRESENTATION_INPUT_CODES.has(json.error?.code)) void load(representationQuery ?? undefined)')
    const codes = slice(dialog, 'const REPRESENTATION_INPUT_CODES', '])')
    for (const code of ['PARTICIPANTS_REQUIRED', 'NAMES_REQUIRED', 'MEAL_UNCONFIRMED', 'OCCASION_UNCONFIRMED']) expect(codes).toContain(`'SPEND_ITEM_REPRESENTATION_${code}'`)
  })

  it('shows the amounts in the expense currency, and what a booking left for a person', () => {
    expect(dialog).toContain('amount: formatCurrency(item.amount, item.currency)')
    expect(dialog).toContain('formatCurrency(l.amount, item.currency)')
    expect(dialog).toContain('json.warnings')
  })
})

describe('the spend settings', () => {
  it('reads a failed connections read as a failure with Retry, not as an installation without Kortköp', () => {
    const load = slice(settings, 'const load = useCallback(async () => {', '}, [errorLocale, t])')
    expect(load).toContain('if (!res.ok || !json.data) {')
    expect(load).toContain('setConnectionsFailed(true)')
    // One group answers both: a failed read says so and offers Retry, an
    // installation without the capability says that, without Retry.
    expect(settings).toContain(') : connectionsFailed || !available ? (')
    expect(settings).toContain("<SettingsRowNote>{connectionsFailed ? t('load_failed') : t('unavailable')}</SettingsRowNote>")
    expect(settings).toContain('{connectionsFailed ? (\n              <SettingsRowEnd>')
  })

  it('keeps unsaved account edits when the connection is read again, and takes what a save stored', () => {
    expect(settings).toContain('setDraft((current) => (JSON.stringify(current) === JSON.stringify(before) ? connection.resolved_settings : current))')
    expect(settings).toContain('if (json.data?.settings) setDraft(json.data.settings as SpendSettingsJson)')
  })

  it('says so when a disconnect never answers', () => {
    const disconnect = slice(settings, 'async function disconnect(connection: SpendConnectionJson) {', '\n  }\n')
    // The confirm stays open and says it in its footer (the action answers the reason).
    expect(disconnect).toContain("} catch {\n          // Not swallowed: the confirm stays open and says it in its footer.\n          return t('disconnect_failed')")
  })

  it('never offers Koppla for Kortköp when the connections could not be read', () => {
    expect(connections).toContain("if (spend.status !== 'fulfilled' || spend.value.error) return 'unknown' as const")
    expect(connections).toContain("connected: status && status.spend !== 'unknown' ? status.spend !== null : null")
  })
})
