import { existsSync, readFileSync } from 'fs'
import path from 'path'
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { WRONG_COMPANY_HREF, WRONG_COMPANY_PATH } from '@/lib/company/wrong-company-route'

// The journey is not rendered in tests, so this guards the wiring in its
// source: the method question shows its two choices plainly, and the
// start-date question does not ask a person without F-skatt for the day they
// registered. Further down: which organisation the journey takes is always a
// deliberate pick, the step that creates the company names it, and a wrong
// one has a way out.
const journey = readFileSync(path.resolve(__dirname, '..', 'OnboardingJourney.tsx'), 'utf8')
const css = readFileSync(path.resolve(__dirname, '..', 'journey.css'), 'utf8')
const onboardingSv = createTranslator({ locale: 'sv', messages: sv, namespace: 'onboarding' })
const onboardingEn = createTranslator({ locale: 'en', messages: en, namespace: 'onboarding' })

/** The source of one `case '<step>':` up to the next case. */
function stepSource(step: string): string {
  const at = journey.indexOf(`case '${step}':`)
  expect(at, `no step ${step}`).toBeGreaterThan(-1)
  const next = journey.indexOf('\n      case ', at + 1)
  return journey.slice(at, next === -1 ? undefined : next)
}

describe('the bookkeeping method question', () => {
  it('offers the two methods without a mark on either', () => {
    const step = stepSource('method')
    expect(step).toContain("{ key: 'accrual', label: t('journey_method_accrual') }")
    expect(step).toContain("{ key: 'cash', label: t('journey_method_cash') }")
    expect(step).not.toContain('rec:')
  })
})

describe('the start-date question for a sole trader', () => {
  it('asks for the first purchase or sale when the person has no F-skatt yet', () => {
    const step = stepSource('fystart')
    expect(step).toContain("state.settings.f_skatt === false")
    expect(step.indexOf("t('journey_fystart_ef_sub_unregistered')")).toBeGreaterThan(-1)
    expect(step.indexOf("t('journey_fystart_ef_sub_unregistered')")).toBeLessThan(step.indexOf("t('journey_fystart_ef_sub')"))
  })

  it('has the line in both languages', () => {
    expect(sv.onboarding.journey_fystart_ef_sub_unregistered).toBe('Dagen firman gjorde sitt första köp eller sin första försäljning.')
    expect(en.onboarding.journey_fystart_ef_sub_unregistered).toBe('The day the business made its first purchase or its first sale.')
  })
})

describe('the search-as-you-type rows', () => {
  it('no hover handler moves the highlight Enter acts on', () => {
    // A pointer resting where the list opens used to highlight a row, and
    // Enter then took that row instead of searching: a fuzzy name match
    // became the company without anyone choosing it.
    const step = stepSource('orgnr')
    expect(step).not.toContain('onMouseEnter')
    expect(step).not.toContain('onMouseOver')
    expect(step).not.toContain('onMouseMove')
    expect(step).not.toContain('onPointer')
    // Only the arrow keys, a new text and a new answer set it.
    const calls = [...journey.matchAll(/setSuggestActive\((.{0,8})/g)].map((m) => m[1])
    expect(calls.length).toBeGreaterThan(2)
    expect(calls.filter((start) => !start.startsWith('-1)') && !start.startsWith('(i) =>'))).toEqual([])
    expect(calls.filter((start) => start.startsWith('(i) =>'))).toHaveLength(2)
  })

  it('the stylesheet still tints the row under the pointer', () => {
    expect(css).toMatch(/\.jny-suggest li:hover, \.jny-suggest li\.is-active \{/)
  })

  it('Enter takes a row only when one is highlighted, and searches otherwise', () => {
    expect(journey).toContain('const active = suggestActive >= 0 ? suggestions[suggestActive] : undefined')
    const enter = journey.slice(journey.indexOf("if (e.key === 'Enter') {"))
    expect(enter.indexOf('pickSuggestion(active)')).toBeLessThan(enter.indexOf('submitOrg('))
    // A click on a row is still a pick.
    expect(stepSource('orgnr')).toMatch(/onMouseDown=\{\(e\) => \{\s*e\.preventDefault\(\)\s*pickSuggestion\(s\)/)
  })

  it('come back after a name search that found nothing', () => {
    // The name search reads Bolagsverket, which does not list a förening:
    // the register rows are the only place it shows, so a miss must not
    // leave them suppressed for the text just searched.
    expect(journey).toContain("(query === lastConfirmed.current && state.lookupNote !== 'nomatch')")
    expect(journey).toContain('[orgTyped, state.step, state.lookupPending, state.searchHits.length, state.lookupNote]')
  })
})

describe('the line that identifies an organisation', () => {
  it('comes from the one helper in every place the journey shows one', () => {
    const step = stepSource('orgnr')
    // The suggestion rows, the search-hit chips and the typed-number preview.
    expect(step.match(/companyLine\(\{/g)).toHaveLength(3)
    expect(stepSource('method')).toContain('companyLine({')
    // No second definition: nothing in the journey formats a number itself.
    expect(journey).not.toContain('identFor')
    expect(journey).not.toContain('formatOrgNumberDisplay')
    expect(journey).toMatch(/import \{ companyLine\b[^}]*\} from '@\/lib\/onboarding-journey\/company-line'/)
  })
})

describe("a sole trader's number, which is the owner's personnummer", () => {
  it('is not in the BankID list, nor in the field the pick opens', () => {
    const picker = readFileSync(path.resolve(__dirname, '../..', 'BankIdCompanyPicker.tsx'), 'utf8')
    expect(picker).toContain('{companyLineNumber({')
    expect(journey).toContain('const pickedText = orgFieldTextForPick(initialOrgNumber, initialLegalName)')
    expect(journey).toContain('const orgInput = orgTyped ?? pickedText')
  })

  it('is what Enter means while the field is untouched, and only then', () => {
    expect(journey).toContain('submitOrg(orgUntouched && initialOrgNumber ? initialOrgNumber : orgInput)')
    // Untouched is kept as such, never read off the text: a name typed or
    // taken from a row can be the firm's own and still mean another company.
    expect(journey).toContain('const [orgTyped, setOrgTyped] = useState<string | null>(null)')
    expect(journey).toContain('const orgUntouched = orgTyped === null')
    const calls = [...journey.matchAll(/setOrgTyped\(([^)]*)\)/g)].map((m) => m[1])
    expect(calls).toEqual(['saved.orgUntouched ? null : saved.orgInput', 'suggestion.name', 'e.target.value'])
    // So a reload keeps what was typed, and does not submit the pick over it.
    expect(journey).toContain('({ journey: state, orgInput, orgUntouched })')
    expect(journey).toMatch(/if \(initialOrgNumber && orgUntouched && state\.step === 'orgnr' [^\n]*\) submitOrg\(initialOrgNumber\)/)
  })

  it('is not in the VAT help, and masked on the card', () => {
    expect(stepSource('moms')).toContain('if (s.vat_number && !vatNumberHoldsPersonalNumber(s.vat_number)) {')
    expect(journey).toContain('const number = orgNumberOnCard(s.org_number)')
  })
})

describe('the question whose answer creates the company', () => {
  it('names the company in its sub line', () => {
    const step = stepSource('method')
    expect(step).toContain("dispatch({ type: 'METHOD_PICKED'")
    expect(step).toMatch(
      /sub=\{t\('journey_method_sub', \{\s*company: companyLine\(\{\s*name: s\.company_name,\s*legalEntityType: s\.entity_type,\s*orgNumber: s\.org_number,\s*city: s\.city,\s*\}\),\s*\}\)\}/,
    )
  })

  it('says so in both languages', () => {
    const company = 'Björkdalens Jaktklubb · Ideell förening · 802400-0000 · Sorsele'
    expect(onboardingSv('journey_method_sub', { company })).toBe(`Företaget skapas när du väljer: ${company}.`)
    expect(onboardingEn('journey_method_sub', { company })).toBe(`The company is created when you choose: ${company}.`)
  })

  it('shows the line on a phone, where the answers under the stations are hidden', () => {
    const flat = css.replace(/\s+/g, ' ')
    expect(flat).toContain('@media (max-width: 640px) { .jny-lbl, .jny-ans { display: none; } }')
    expect(flat).not.toMatch(/@media \(max-width: \d+px\) \{[^}]*\.jny-qsub/)
  })
})

describe('the stop for a company the user already has', () => {
  const stop = journey.slice(journey.indexOf('    if (duplicate) {'), journey.indexOf('    switch (state.step) {'))

  it('sends the copies the user said yes to with the creation, which asks again', () => {
    const create = journey.slice(journey.indexOf('    createCompanyFromOnboarding({'))
    expect(create.slice(0, create.indexOf('.then('))).toContain('besideCompanyIds,')
    const refused = create.slice(create.indexOf("if (result.error === 'company_exists') {"), create.indexOf("code: 'company_exists'"))
    expect(refused).toContain('setDupMatch(canonical ? existingCompanyMatch(canonical, result.existingCompanies) : null)')
  })

  it('a copy is a yes to the companies on screen', () => {
    expect(stop).toMatch(/if \(k === 'copy'\) \{\s*setBesideCompanyIds\(copies\.map\(\(c\) => c\.id\)\)/)
  })

  it('opening one ends the setup in this tab, once it is open', () => {
    const open = stop.slice(stop.indexOf('performCompanySwitch(picked.id)'))
    expect(open.indexOf('setDupSwitchFailed(true)')).toBeGreaterThan(-1)
    expect(open.indexOf('navigation.clear()')).toBeGreaterThan(open.indexOf('setDupSwitchFailed(true)'))
  })

  it('goes back to the number as it was last given, not to a question it stands in front of', () => {
    expect(journey).toContain("if (duplicate) return navigation.backTo((saved) => saved.journey.step === 'orgnr', stepBack, 'latest')")
    expect(journey).toMatch(/onClick=\{goBack\}>\s*&lsaquo; \{t\('back'\)\}/)
  })
})

describe('the done screen', () => {
  const backRow = journey.slice(journey.indexOf('<div className="jny-backrow">'))
  const row = backRow.slice(0, backRow.indexOf('\n        </div>'))

  it('carries the way out of a wrong company where Tillbaka was', () => {
    expect(row).toContain("state.step === 'done'")
    expect(row).toContain("{t('journey_done_wrong_company')}")
    expect(row).toMatch(/<Link className="jny-link" href=\{WRONG_COMPANY_HREF\}>\s*\{t\('journey_done_wrong_company_link'\)\}/)
    // Tillbaka stays on every other step.
    expect(row).toContain("&lsaquo; {t('back')}")
  })

  it('leads to the settings page that holds the delete with the typed name', () => {
    expect(WRONG_COMPANY_HREF).toBe('/settings/company#wrong-company')
    const src = path.resolve(__dirname, '../../../..')
    expect(existsSync(path.join(src, 'app/(dashboard)', WRONG_COMPANY_PATH, 'page.tsx'))).toBe(true)
  })

  it('deletes nothing itself', () => {
    expect(journey).not.toContain('/delete')
    expect(journey).not.toContain('confirm_name')
  })

  it('has the line in both languages', () => {
    expect(`${sv.onboarding.journey_done_wrong_company} ${sv.onboarding.journey_done_wrong_company_link}`).toBe(
      'Fel företag? Radera det och lägg till rätt',
    )
    expect(`${en.onboarding.journey_done_wrong_company} ${en.onboarding.journey_done_wrong_company_link}`).toBe(
      'Wrong company? Delete it and add the right one',
    )
  })
})

describe('a name search that finds nothing', () => {
  it('says what works instead of blaming a new registration', () => {
    expect(sv.onboarding.journey_search_nomatch).toBe(
      'Inget företag matchade. Enskilda firmor går inte att söka på namn: skriv personnumret, annars organisationsnumret.',
    )
    expect(en.onboarding.journey_search_nomatch).toBe(
      'No company matched. An enskild firma cannot be searched by name: type the personal identity number, otherwise the organisation number.',
    )
  })
})

describe('a company without F-skatt, moms and employer registration', () => {
  // SCB calls such a company "ej verksam". Only Bolagsverket can strike a
  // company off, so no line built on SCB's status says "avregistrerat".
  it('is said to lack the registrations in the list, under the number and on the card', () => {
    const step = stepSource('orgnr')
    expect(step).toContain("s.active ? null : t('journey_fact_unregistered')")
    expect(step).toContain("preview.result.lacksTaxRegistrations ? t('journey_fact_unregistered') : null")
    expect(journey).toContain("notes.push(t('journey_note_unregistered'))")
    expect(sv.onboarding.journey_fact_unregistered).toBe('Saknar registrering för F-skatt, moms och arbetsgivare')
    for (const line of [sv.onboarding.journey_fact_unregistered, sv.onboarding.journey_note_unregistered]) {
      expect(line).not.toMatch(/avregistrer/i)
    }
    expect(en.onboarding.journey_fact_unregistered).not.toMatch(/deregister/i)
  })
})

describe('the F-skatt lines', () => {
  it('promise no reminder: nothing in the app creates one', () => {
    for (const messages of [sv.onboarding, en.onboarding]) {
      expect(messages.journey_note_fskatt).toContain('verksamt.se')
      for (const line of [messages.journey_note_fskatt, messages.journey_fskatt_info]) {
        expect(line).not.toMatch(/påminn|remind/i)
      }
    }
  })
})
