import { describe, it, expect } from 'vitest'
import { initJourney, journeyReducer, withAnswersOf, type JourneyAction, type JourneyInit, type JourneyState } from '../reducer'
import {
  previousStepIndex,
  readNavigationDraft,
  recordNavigation,
  resumeDraft,
  type NavigationDraft,
} from '@/lib/onboarding/navigation'

/**
 * The journey in one browser tab, recorded and restored the way
 * useOnboardingNavigation does it: an entry per question, and Back, a jump in
 * the browser's history and a refresh all through RESTORE.
 */
function openTab(init: JourneyInit = {}) {
  let state = initJourney(init)
  let draft: NavigationDraft<JourneyState> = recordNavigation<JourneyState>(null, state.step, state, 0)
  const record = () => {
    draft = recordNavigation(draft, state.step, state, 0, withAnswersOf)
  }
  const restore = (index: number) => {
    draft = { ...draft, index }
    state = journeyReducer(state, { type: 'RESTORE', state: draft.entries[index].state })
    record()
  }
  const tab = {
    get state() {
      return state
    },
    get step() {
      return state.step
    },
    get name() {
      return state.settings.company_name
    },
    get nameConfirmed() {
      return state.nameConfirmedForEf
    },
    do(...actions: JourneyAction[]) {
      for (const action of actions) {
        state = journeyReducer(state, action)
        record()
      }
      return tab
    },
    back() {
      restore(previousStepIndex(draft))
      return tab
    },
    jumpToFirst(step: string) {
      restore(draft.entries.findIndex((entry) => entry.step === step))
      return tab
    },
    refresh() {
      const saved = readNavigationDraft<JourneyState>(JSON.stringify(draft), 0)
      const resumed = resumeDraft(saved, { index: draft.index, depth: draft.index })
      if (!resumed.draft) throw new Error('the draft did not survive')
      draft = resumed.draft
      state = initJourney(init)
      restore(draft.index)
      return tab
    },
  }
  return tab
}

const NUMBER = '19850420-1234'
const submit = (orgNumber = NUMBER): JourneyAction => ({ type: 'ORG_SUBMITTED', orgNumber })
/** A sole trader found by number; '' is one whose firm name Bolagsverket struck off. */
const found = (companyName: string): JourneyAction => ({
  type: 'LOOKUP_RESULT',
  outcome: {
    status: 'found',
    result: {
      companyName,
      isCeased: false,
      address: { street: 'Storgatan 1', postalCode: '211 34', city: 'Malmö' },
      registration: { fTax: true, vat: false },
      bankAccounts: [],
      email: null,
      phone: null,
      sniCodes: [],
      legalEntityType: 'Enskild näringsidkare',
    },
  },
})
/** A firm picked from the BankID list, under the name its role has. */
const bankId: JourneyInit = { initialOrgNumber: NUMBER, initialEntityType: 'enskild_firma', initialLegalName: 'Gamla Firman' }
const noAnswer: JourneyAction = { type: 'LOOKUP_RESULT', outcome: { status: 'error' } }
const pickForm: JourneyAction = { type: 'ENTITY_PICKED', entityType: 'enskild_firma' }
/** The lookup misses and SCB answers for the number. */
const fromScb = (companyName: string): JourneyAction => ({
  type: 'LOOKUP_RESULT',
  outcome: {
    status: 'not_found',
    registry: {
      source: 'scb',
      companyName,
      legalEntityType: 'Enskild näringsidkare',
      address: null,
      registration: { fTax: null, vat: null },
    },
  },
})
const typeName = (name: string): JourneyAction => ({ type: 'NAME_SUBMITTED', name })
const OTHER_NUMBER = '19850421-1234'

describe('a name the owner typed, through Back and a refresh', () => {
  it('stands when the owner goes back and sends the same number again', () => {
    const tab = openTab().do(submit(), found(''), typeName('Nya Firman'))
    expect(tab.step).toBe('fy')
    tab.back().back()
    expect([tab.step, tab.name, tab.nameConfirmed]).toEqual(['orgnr', 'Nya Firman', true])
    tab.do(submit(), found(''))
    expect([tab.step, tab.name]).toEqual(['fy', 'Nya Firman'])
  })

  it('stands when the browser jumps back to its question from another number', () => {
    const tab = openTab().do(
      submit(),
      found(''),
      typeName('Nya Firman'),
      { type: 'FY_CALENDAR_CONFIRMED' },
      { type: 'VAT_ANSWERED', registered: false },
      { type: 'METHOD_PICKED', method: 'cash' },
      { type: 'SUBMIT_FAILED', code: 'org_number_invalid' },
      submit(OTHER_NUMBER),
      found('Annan Firma'),
    )
    expect([tab.step, tab.name, tab.nameConfirmed]).toEqual(['fy', 'Annan Firma', false])
    tab.jumpToFirst('name')
    expect([tab.name, tab.nameConfirmed]).toEqual(['Nya Firman', true])
    tab.back().do(submit(), found(''))
    expect([tab.step, tab.name]).toEqual(['fy', 'Nya Firman'])
  })

  it.each(['orgnr', 'form'])('is there again when the browser jumps to the %s question and forward', (before) => {
    const tab = openTab().do(
      submit(),
      noAnswer,
      pickForm,
      typeName('Nya Firman'),
      { type: 'ADDRESS_SUBMITTED', addressLine1: 'Storgatan 1', postalCode: '211 34', city: 'Malmö' },
      { type: 'FSKATT_ANSWERED', fskatt: true },
      { type: 'FY_CALENDAR_CONFIRMED' },
      { type: 'VAT_ANSWERED', registered: false },
      { type: 'METHOD_PICKED', method: 'cash' },
      { type: 'SUBMIT_FAILED', code: 'org_number_invalid' },
      submit(OTHER_NUMBER),
      found('Annan Firma'),
    )
    tab.jumpToFirst(before)
    expect(tab.name).toBeUndefined()
    tab.jumpToFirst('address')
    expect([tab.name, tab.nameConfirmed]).toEqual(['Nya Firman', true])
  })

  it.each(['Nya F', ''])('is asked about again when the owner had changed it to "%s" and never pressed Enter', (draft) => {
    const tab = openTab().do(submit(), noAnswer, pickForm, typeName('Nya Firman'))
    // By way of the form question, which then holds the answered name.
    tab.back().back().jumpToFirst('name').do({ type: 'DRAFT_SETTINGS', settings: { company_name: draft } })
    tab.back().do(pickForm)
    expect([tab.step, tab.name]).toEqual(['name', draft])
  })

  it('stands through a refresh, which opens with the BankID name again', () => {
    const tab = openTab(bankId).do(submit(), found(''), typeName('Nya Firman')).refresh()
    expect([tab.step, tab.name, tab.nameConfirmed]).toEqual(['fy', 'Nya Firman', true])
    // Also when the lookup did not answer the last time it was asked.
    tab.back().back().do(submit(), noAnswer).refresh()
    expect([tab.step, tab.name, tab.nameConfirmed]).toEqual(['address', 'Nya Firman', true])
  })
})

describe('a name the owner typed, when the number changes', () => {
  /** At the number question again, after naming the firm of the first number. */
  const named = (init?: JourneyInit) => openTab(init).do(submit(), found(''), typeName('Nya Firman')).back().back()

  it('is asked for again when another number is typed', () => {
    const tab = named().do(submit(OTHER_NUMBER), found(''))
    expect([tab.step, tab.name]).toEqual(['name', undefined])
  })

  it('is asked for again when another firm is found by name', () => {
    const answer = found('')
    if (answer.type !== 'LOOKUP_RESULT' || answer.outcome.status !== 'found') throw new Error('not a found answer')
    const hit = { orgNumber: OTHER_NUMBER, formerName: 'Annan Firma', result: answer.outcome.result }
    const tab = named().do(
      { type: 'SEARCH_SUBMITTED', query: 'Annan Firma' },
      { type: 'SEARCH_RESULT', outcome: { status: 'found', hits: [hit] } },
      { type: 'SEARCH_HIT_PICKED', hit },
    )
    expect([tab.step, tab.name]).toEqual(['name', undefined])
  })

  it('is asked for again when the number was dropped first', () => {
    const tab = named(bankId).do(
      submit(),
      { type: 'LOOKUP_RESULT', outcome: { status: 'not_found' } },
      { type: 'NOTFOUND_EDIT' },
      submit(OTHER_NUMBER),
      found(''),
    )
    expect([tab.step, tab.name]).toEqual(['name', undefined])
  })

  it('is offered as the answer when nothing is known of the other number', () => {
    // Nor its form: the first number's register said it, so it is asked.
    const tab = named().do(submit(OTHER_NUMBER), noAnswer)
    expect(tab.step).toBe('form')
    tab.do(pickForm)
    expect([tab.step, tab.name, tab.nameConfirmed]).toEqual(['name', 'Nya Firman', false])
  })

  it('stands for the same number written another way', () => {
    const tab = named().do(submit('8504201234'), found(''))
    expect([tab.step, tab.name]).toEqual(['fy', 'Nya Firman'])
  })

  it('stands when the number corrects one the server refused', () => {
    const tab = openTab().do(
      submit(),
      found(''),
      typeName('Nya Firman'),
      { type: 'FY_CALENDAR_CONFIRMED' },
      { type: 'VAT_ANSWERED', registered: false },
      { type: 'METHOD_PICKED', method: 'cash' },
      { type: 'SUBMIT_FAILED', code: 'org_number_invalid' },
      submit(OTHER_NUMBER),
      found(''),
    )
    expect([tab.step, tab.name]).toEqual(['fy', 'Nya Firman'])
  })
})

describe("a register's name, through Back and a refresh", () => {
  it('does not return with a refresh once the lookup dropped it', () => {
    const tab = openTab(bankId).do(submit(), found('')).refresh()
    expect([tab.step, tab.name]).toEqual(['name', undefined])
  })

  it('stays through a refresh that opens with the number alone', () => {
    const tab = openTab({ initialOrgNumber: NUMBER }).do(submit(), fromScb('Registrerade Firman')).refresh()
    expect([tab.step, tab.name]).toEqual(['name', 'Registrerade Firman'])
  })

  it('gives way on a refresh to the BankID name when it came with another number', () => {
    const tab = openTab(bankId).do(submit(OTHER_NUMBER), found('Annan Firma')).back().do(submit(), noAnswer)
    tab.refresh()
    expect(tab.name).toBe('Gamla Firman')
  })

  it('stays dropped when the browser jumps to a question that still had it', () => {
    const missed: JourneyAction = { type: 'LOOKUP_RESULT', outcome: { status: 'not_found' } }
    const tab = openTab().do(submit(), fromScb('Gamla Firman'))
    tab.back().do(submit(), missed, { type: 'NOTFOUND_EDIT' }, submit(), missed)
    expect([tab.step, tab.name]).toEqual(['notfound', undefined])
    tab.jumpToFirst('orgnr')
    expect(tab.name).toBeUndefined()
  })

  it('is still nobody\'s answer after Back, so the next lookup can drop it', () => {
    const tab = openTab().do(
      {
        type: 'SUGGESTION_PICKED',
        suggestion: { orgNumber: NUMBER, name: 'Gamla Firman', legalEntityType: 'Enskild näringsidkare', city: null, active: true },
      },
      noAnswer,
    )
    expect([tab.step, tab.name]).toEqual(['name', 'Gamla Firman'])
    tab.back()
    expect([tab.step, tab.nameConfirmed]).toEqual(['orgnr', false])
    tab.do(submit(), found(''))
    expect([tab.step, tab.name]).toEqual(['name', undefined])
  })

  it('is asked about when SCB answers with it after the owner typed another', () => {
    const tab = openTab().do(submit(), found(''), typeName('Nya Firman')).back().back()
    tab.do(submit(), fromScb('Gamla Firman'))
    expect([tab.step, tab.name, tab.nameConfirmed]).toEqual(['name', 'Gamla Firman', false])
  })
})

describe('what a register said about one number, when another is given', () => {
  const AB = '556677-8899'
  const OTHER_AB = '559999-9999'
  /** A register's answer for an aktiebolag: the name, the form, an address and F-skatt. */
  const foundAb: JourneyAction = {
    type: 'LOOKUP_RESULT',
    outcome: {
      status: 'found',
      result: {
        companyName: 'Första Bolaget AB',
        isCeased: false,
        address: { street: 'Storgatan 1', postalCode: '211 34', city: 'Malmö' },
        registration: { fTax: true, vat: false },
        bankAccounts: [],
        email: null,
        phone: null,
        sniCodes: [],
        legalEntityType: 'AB',
      },
    },
  }
  const facts = (tab: ReturnType<typeof openTab>) => {
    const s = tab.state.settings
    return {
      step: tab.step,
      name: s.company_name,
      form: s.entity_type,
      fskatt: s.f_skatt,
      fromRegister: tab.state.fSkattFromRegister,
      street: s.address_line1,
    }
  }
  const nothingOfTheFirst = { name: undefined, form: undefined, fskatt: undefined, fromRegister: false, street: undefined }

  it.each([
    ['fails', [noAnswer]],
    ['is off', [{ type: 'LOOKUP_RESULT', outcome: { status: 'disabled' } } as JourneyAction]],
    ['finds nothing', [{ type: 'LOOKUP_RESULT', outcome: { status: 'not_found' } } as JourneyAction, { type: 'NOTFOUND_CONTINUE' } as JourneyAction]],
  ])('asks the second number for its form and name when the lookup %s', (_, miss) => {
    const tab = openTab().do(submit(AB), foundAb).back().do(submit(OTHER_AB), ...miss)
    expect(facts(tab)).toEqual({ step: 'form', ...nothingOfTheFirst })
    tab.do({ type: 'ENTITY_PICKED', entityType: 'aktiebolag' })
    expect(tab.step).toBe('name')
  })

  it('asks the same of a company that came in through BankID, also after a refresh', () => {
    const viaBankId: JourneyInit = { initialOrgNumber: AB, initialEntityType: 'aktiebolag', initialLegalName: 'Första Bolaget' }
    const tab = openTab(viaBankId).do(submit(AB), foundAb).refresh().back().do(submit(OTHER_AB), noAnswer)
    expect(facts(tab)).toEqual({ step: 'form', ...nothingOfTheFirst })
  })

  it('asks a second sole trader for the name, the address and F-skatt', () => {
    // Skatteverket's test personnummer: valid, so the second one settles the form.
    const tab = openTab().do(submit('19900101-2385'), found('Gamla Firman')).back().do(submit('19900209-2386'), noAnswer)
    expect(facts(tab)).toEqual({ step: 'name', ...nothingOfTheFirst, form: 'enskild_firma' })
    tab.do(typeName('Nya Firman'))
    expect([tab.step, tab.state.settings.address_line1]).toEqual(['address', undefined])
    tab.do({ type: 'ADDRESS_SUBMITTED', addressLine1: 'Nygatan 2' })
    expect(tab.step).toBe('fskatt')
  })

  it('drops what SCB said for the first number', () => {
    const scb: JourneyAction = {
      type: 'LOOKUP_RESULT',
      outcome: {
        status: 'not_found',
        registry: {
          source: 'scb',
          companyName: 'Första Bolaget AB',
          legalEntityType: 'AB',
          address: { street: 'Storgatan 1', postalCode: '211 34', city: 'Malmö' },
          registration: { fTax: true, vat: null },
        },
      },
    }
    const tab = openTab().do(submit(AB), scb).back().do(submit(OTHER_AB), noAnswer)
    expect(facts(tab)).toEqual({ step: 'form', ...nothingOfTheFirst })
  })

  it('asks for the address again once the first number\'s address is dropped', () => {
    // SCB gives an address but no form; the owner picks one, then another.
    const scbNoForm: JourneyAction = {
      type: 'LOOKUP_RESULT',
      outcome: {
        status: 'not_found',
        registry: {
          source: 'scb',
          companyName: 'Första Bolaget AB',
          legalEntityType: null,
          address: { street: 'Storgatan 1', postalCode: '211 34', city: 'Malmö' },
          registration: { fTax: null, vat: null },
        },
      },
    }
    const tab = openTab().do(submit(AB), scbNoForm, { type: 'ENTITY_PICKED', entityType: 'aktiebolag' })
    expect(tab.step).toBe('fskatt')
    tab.back().do({ type: 'ENTITY_PICKED', entityType: 'enskild_firma' }, submit('19900209-2386'), noAnswer, typeName('Nya Firman'))
    expect([tab.step, tab.state.settings.address_line1]).toEqual(['address', undefined])
  })

  it("keeps only the second company's own facts when it is picked from the suggestions", () => {
    const tab = openTab().do(submit(AB), foundAb).back().do(
      {
        type: 'SUGGESTION_PICKED',
        suggestion: { orgNumber: OTHER_AB, name: 'Andra Bolaget AB', legalEntityType: 'AB', city: null, active: true },
      },
      noAnswer,
    )
    expect(facts(tab)).toEqual({ step: 'address', ...nothingOfTheFirst, name: 'Andra Bolaget AB', form: 'aktiebolag' })
  })

  const afterBankId: JourneyInit = { initialOrgNumber: AB, initialEntityType: 'aktiebolag', initialLegalName: 'Första Bolaget' }
  const pickSoleTrader: JourneyAction[] = [
    {
      type: 'SUGGESTION_PICKED',
      suggestion: { orgNumber: OTHER_NUMBER, name: 'Gamla Firman', legalEntityType: 'Enskild näringsidkare', city: null, active: true },
    },
    { type: 'LOOKUP_RESULT', outcome: { status: 'not_found' } },
    { type: 'NOTFOUND_CONTINUE' },
  ]
  it.each([
    ['picked from the suggestions', {}, pickSoleTrader],
    ['picked from the suggestions after a BankID aktiebolag', afterBankId, pickSoleTrader],
    ['typed, with SCB answering', {}, [submit(OTHER_NUMBER), fromScb('Gamla Firman')]],
    ['typed, with SCB answering, after a BankID aktiebolag', afterBankId, [submit(OTHER_NUMBER), fromScb('Gamla Firman')]],
  ] as [string, JourneyInit, JourneyAction[]][])("asks a sole trader %s to confirm SCB's name", (_, init, actions) => {
    const tab = openTab(init).do(submit(AB), foundAb).back().do(...actions)
    expect([tab.step, tab.name, tab.nameConfirmed]).toEqual(['name', 'Gamla Firman', false])
  })

  it('still answers for the first number when it is sent again', () => {
    const tab = openTab().do(submit(AB), foundAb).back().do(submit(AB), noAnswer)
    expect(facts(tab)).toEqual({
      step: 'address',
      name: 'Första Bolaget AB',
      form: 'aktiebolag',
      fskatt: true,
      fromRegister: true,
      street: 'Storgatan 1',
    })
  })

  it("keeps the owner's own answers for a corrected number", () => {
    const tab = openTab().do(
      submit(AB),
      noAnswer,
      { type: 'ENTITY_PICKED', entityType: 'aktiebolag' },
      typeName('Mitt Bolag AB'),
      { type: 'ADDRESS_SUBMITTED', addressLine1: 'Nygatan 2', postalCode: '111 22', city: 'Stockholm' },
      { type: 'FSKATT_ANSWERED', fskatt: true },
    )
    tab.jumpToFirst('orgnr').do(submit(OTHER_AB), noAnswer)
    // The name is offered, not taken: the other number can be another company.
    expect(facts(tab)).toEqual({
      step: 'name',
      name: 'Mitt Bolag AB',
      form: 'aktiebolag',
      fskatt: true,
      fromRegister: false,
      street: 'Nygatan 2',
    })
    tab.do(typeName('Mitt Bolag AB'))
    expect(tab.step).toBe('address')
  })

  it.each(['Registrets Firma', 'Min Firma'])("asks an aktiebolag for its name when a sole trader's was given before it (%s)", (given) => {
    const pickAb: JourneyAction = { type: 'ENTITY_PICKED', entityType: 'aktiebolag' }
    const tab = openTab().do(submit(), fromScb('Registrets Firma'), typeName(given)).jumpToFirst('orgnr')
    tab.do(submit(AB), noAnswer)
    expect(tab.step).toBe('form')
    tab.do(pickAb)
    expect([tab.step, tab.name]).toEqual(['name', given])
    // Not skipped by going back and answering the same again.
    tab.back().do(pickAb)
    expect(tab.step).toBe('name')
    tab.jumpToFirst('orgnr').do(submit(AB), noAnswer)
    expect(tab.step).toBe('name')
    tab.do(typeName('Bolaget AB'))
    expect([tab.step, tab.name]).toEqual(['address', 'Bolaget AB'])
  })

  it('asks for the form when a personnummer settled it and an aktiebolag number follows', () => {
    const tab = openTab().do(submit('19900101-2385'), noAnswer, typeName('Min Firma')).jumpToFirst('orgnr')
    tab.do(submit(AB), noAnswer)
    expect([tab.step, tab.state.settings.entity_type]).toEqual(['form', undefined])
    tab.do({ type: 'ENTITY_PICKED', entityType: 'aktiebolag' })
    expect([tab.step, tab.name]).toEqual(['name', 'Min Firma'])
  })

  it('asks for the name when the register finds the second number without one', () => {
    if (foundAb.type !== 'LOOKUP_RESULT' || foundAb.outcome.status !== 'found') throw new Error('not a found result')
    const nameless: JourneyAction = {
      type: 'LOOKUP_RESULT',
      outcome: { status: 'found', result: { ...foundAb.outcome.result, companyName: '' } },
    }
    const tab = openTab().do(submit(AB), noAnswer, { type: 'ENTITY_PICKED', entityType: 'aktiebolag' }, typeName('Mitt Bolag AB'))
    tab.jumpToFirst('orgnr').do(submit(OTHER_AB), nameless)
    expect([tab.step, tab.name]).toEqual(['name', 'Mitt Bolag AB'])
  })

  it('asks a BankID sole trader for the name again when the number is changed', () => {
    const tab = openTab(bankId).do(submit('19900101-2385'), noAnswer, typeName('Min Firma')).jumpToFirst('orgnr')
    tab.do(submit('19900209-2386'), noAnswer)
    expect([tab.step, tab.name]).toEqual(['name', 'Min Firma'])
  })

  it("keeps a register's name the owner confirmed, offered again for the other number", () => {
    const tab = openTab().do(submit(), fromScb('Gamla Firman'), typeName('Gamla Firman')).back().back()
    tab.do(submit(OTHER_NUMBER), noAnswer)
    expect(tab.step).toBe('form')
    tab.do(pickForm)
    expect([tab.step, tab.name, tab.nameConfirmed]).toEqual(['name', 'Gamla Firman', false])
  })

  it("keeps the owner's own F-skatt answer when it matches what the register said", () => {
    const tab = openTab().do(
      submit(AB),
      noAnswer,
      { type: 'ENTITY_PICKED', entityType: 'aktiebolag' },
      typeName('Mitt Bolag AB'),
      { type: 'ADDRESS_SUBMITTED', addressLine1: 'Nygatan 2', postalCode: '111 22', city: 'Stockholm' },
      { type: 'FSKATT_ANSWERED', fskatt: true },
      { type: 'FY_CALENDAR_CONFIRMED' },
      { type: 'VAT_ANSWERED', registered: false },
      { type: 'METHOD_PICKED', method: 'cash' },
      { type: 'SUBMIT_FAILED', code: 'org_number_invalid' },
      submit(AB),
      foundAb,
    )
    expect([tab.state.settings.f_skatt, tab.state.fSkattFromRegister]).toEqual([true, true])
    tab.jumpToFirst('fskatt').do({ type: 'FSKATT_ANSWERED', fskatt: true })
    expect([tab.state.settings.f_skatt, tab.state.fSkattFromRegister]).toEqual([true, false])
    tab.jumpToFirst('orgnr').do(submit(OTHER_AB), noAnswer)
    expect(facts(tab)).toEqual({ step: 'form', ...nothingOfTheFirst, fskatt: true, fromRegister: false })
  })

  it("drops a BankID role's facts restored by a refresh after the number went away and came back", () => {
    const viaBankId: JourneyInit = { initialOrgNumber: AB, initialEntityType: 'aktiebolag', initialLegalName: 'Rollens Bolag AB' }
    const tab = openTab(viaBankId).do(submit(AB), noAnswer).back().do(submit(OTHER_AB), noAnswer).back().do(submit(AB), noAnswer)
    tab.refresh()
    expect([tab.step, tab.name, tab.state.settings.entity_type]).toEqual(['form', 'Rollens Bolag AB', 'aktiebolag'])
    tab.back().do(submit(OTHER_AB), noAnswer)
    expect(facts(tab)).toEqual({ step: 'form', ...nothingOfTheFirst })
  })
})

describe('a number dropped on the way back to the number question', () => {
  const AB = '556677-8899'
  const missed: JourneyAction = { type: 'LOOKUP_RESULT', outcome: { status: 'not_found' } }
  const ceased: JourneyAction = {
    type: 'LOOKUP_RESULT',
    outcome: {
      status: 'found',
      result: {
        companyName: 'Avvecklade Bolaget AB',
        isCeased: true,
        address: { street: 'Storgatan 1', postalCode: '211 34', city: 'Malmö' },
        registration: { fTax: false, vat: false },
        bankAccounts: [],
        email: null,
        phone: null,
        sniCodes: [],
        legalEntityType: 'AB',
      },
    },
  }
  const pick = (entityType: 'aktiebolag' | 'enskild_firma'): JourneyAction => ({ type: 'ENTITY_PICKED', entityType })
  const toTheEnd: JourneyAction[] = [
    typeName('Mitt Bolag AB'),
    { type: 'ADDRESS_SUBMITTED', addressLine1: 'Nygatan 2', postalCode: '111 22', city: 'Stockholm' },
    { type: 'FSKATT_ANSWERED', fskatt: true },
    { type: 'FY_CALENDAR_CONFIRMED' },
    { type: 'VAT_ANSWERED', registered: false },
  ]

  it('comes back with the "not found" stop, and the company is created with it', () => {
    const tab = openTab().do(submit(AB), missed, { type: 'NOTFOUND_EDIT' })
    expect([tab.step, tab.state.settings.org_number]).toEqual(['orgnr', undefined])
    tab.back()
    expect([tab.step, tab.state.settings.org_number]).toEqual(['notfound', AB])
    tab.do({ type: 'NOTFOUND_CONTINUE' }, pick('aktiebolag'), ...toTheEnd)
    expect([tab.step, tab.state.settings.org_number]).toEqual(['method', AB])
  })

  it('comes back with the ceased company, its name and its form', () => {
    const tab = openTab().do(submit(AB), ceased, { type: 'CEASED_EDIT' }).back()
    const s = tab.state.settings
    expect([tab.step, s.org_number, s.company_name, s.entity_type]).toEqual(['ceased', AB, 'Avvecklade Bolaget AB', 'aktiebolag'])
  })

  it('comes back with the form picker as it was, so another form asks for the number again', () => {
    const tab = openTab().do(submit(AB), noAnswer, pick('enskild_firma')).back().do(pick('aktiebolag'))
    expect([tab.step, tab.state.settings.org_number]).toEqual(['orgnr', undefined])
    tab.back()
    expect([tab.step, tab.state.settings.org_number, tab.state.settings.entity_type]).toEqual(['form', AB, 'enskild_firma'])
    tab.do(pick('aktiebolag'))
    expect([tab.step, tab.state.settings.org_number]).toEqual(['orgnr', undefined])
  })

  it('comes back through a refresh too', () => {
    const tab = openTab().do(submit(AB), missed, { type: 'NOTFOUND_EDIT' }).refresh().back()
    expect([tab.step, tab.state.settings.org_number]).toEqual(['notfound', AB])
  })
})
