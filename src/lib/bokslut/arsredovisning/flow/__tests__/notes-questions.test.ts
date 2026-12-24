import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NarrativeUpdateSchema } from '../../workflow-schemas'
import type { ArsredovisningData, NoteEntry } from '../../types'
import { MEDELANTAL_MISSING_NOTE } from '@/lib/salary/medelantal'
import { flowIssueKind } from '../issues'
import {
  AVERAGE_EMPLOYEES_CODE,
  NOTES_QUESTION_CODES,
  averageEmployeesPatch,
  isNotesQuestionCode,
  longTermDebtNeedsAmount,
  longTermDebtPatch,
  noteSource,
  noteSubject,
  notesAnswers,
  parentCompanyPatch,
  textAnswerPatch,
} from '../notes-questions'

type Disclosures = ArsredovisningData['disclosures']

const NONE_CONFIRMED: Disclosures['confirmations'] = {
  long_term_debt_over_five_years: false,
  securities_pledged: false,
  contingent_liabilities: false,
  parent_company: false,
}

function report(disclosures: Partial<Disclosures> = {}, noter: NoteEntry[] = []): ArsredovisningData {
  return {
    noter,
    disclosures: {
      long_term_debt_over_five_years: null,
      securities_pledged: null,
      contingent_liabilities: null,
      parent_company_name: null,
      parent_company_org_number: null,
      parent_company_city: null,
      medelantal_anstallda_override: null,
      omit_kassaflodesanalys: false,
      kassaflodesanalys_omission_confirmed: false,
      confirmations: NONE_CONFIRMED,
      ...disclosures,
    },
  } as unknown as ArsredovisningData
}

/** Every save the step builds must pass the route's own schema. */
function expectAccepted(patch: unknown) {
  expect(NarrativeUpdateSchema.safeParse(patch).success).toBe(true)
}

describe('notesAnswers', () => {
  it('leaves every question open until it is confirmed', () => {
    const { answers } = notesAnswers(report({ securities_pledged: 'Företagsinteckning 100 000 kr' }))
    expect(answers).toEqual({
      long_term_debt: null,
      securities_pledged: null,
      contingent_liabilities: null,
      parent_company: null,
    })
  })

  it('reads a confirmed question as Ja when its note says something and Nej when it prints Inga', () => {
    const { answers } = notesAnswers(
      report({
        long_term_debt_over_five_years: 250000,
        securities_pledged: 'Företagsinteckning 100 000 kr',
        contingent_liabilities: '  ',
        confirmations: {
          long_term_debt_over_five_years: true,
          securities_pledged: true,
          contingent_liabilities: true,
          parent_company: true,
        },
      }),
    )
    expect(answers).toEqual({
      long_term_debt: true,
      securities_pledged: true,
      contingent_liabilities: false,
      parent_company: false,
    })
  })

  it('reads the register in Avtal och åtaganden as a Ja when nothing is typed over it', () => {
    const answers = notesAnswers(
      report({
        from_registers: {
          securities_pledged: 'Företagsinteckning 500 000 kr',
          contingent_liabilities: null,
          parent_company: { name: 'Moder AB', org_number: '556677-8899', city: 'Lund' },
        },
        confirmations: { ...NONE_CONFIRMED, securities_pledged: true, parent_company: true },
      }),
    )
    expect(answers.answers.securities_pledged).toBe(true)
    expect(answers.answers.parent_company).toBe(true)
    expect(answers.register).toEqual({
      securities_pledged: 'Företagsinteckning 500 000 kr',
      contingent_liabilities: null,
      parent_company: 'Moder AB',
    })
  })
})

describe('the saves the answers make', () => {
  it('stores Nej as no text and a confirmation, which prints Inga', () => {
    const patch = textAnswerPatch('securities_pledged', false, 'left over', null)
    expect(patch).toEqual({ securities_pledged: null, securities_pledged_confirmed: true })
    expectAccepted(patch)
  })

  it('stores Ja with its text, and Ja without a text as no answer yet', () => {
    expect(textAnswerPatch('contingent_liabilities', true, ' Borgen 150 000 kr ', null)).toEqual({
      contingent_liabilities: 'Borgen 150 000 kr',
      contingent_liabilities_confirmed: true,
    })
    expect(textAnswerPatch('contingent_liabilities', true, '', null)).toEqual({
      contingent_liabilities: null,
      contingent_liabilities_confirmed: false,
    })
  })

  it('confirms the register text on Ja, and refuses a Nej the register would print over', () => {
    expect(textAnswerPatch('securities_pledged', true, '', 'Pant')).toEqual({
      securities_pledged: null,
      securities_pledged_confirmed: true,
    })
    expect(textAnswerPatch('securities_pledged', false, '', 'Pant')).toBeNull()
    expect(parentCompanyPatch(false, { name: '', orgNumber: '', city: '' }, 'Moder AB')).toBeNull()
  })

  it('stores a debt amount above zero, and reads no amount or zero as no answer yet', () => {
    const patch = longTermDebtPatch(true, '250 000')
    expect(patch).toEqual({ long_term_debt_over_five_years: 250000, long_term_debt_over_five_years_confirmed: true })
    expectAccepted(patch)
    expect(longTermDebtPatch(true, '')).toEqual({
      long_term_debt_over_five_years: null,
      long_term_debt_over_five_years_confirmed: false,
    })
    expect(longTermDebtPatch(true, '0')).toEqual({
      long_term_debt_over_five_years: null,
      long_term_debt_over_five_years_confirmed: false,
    })
    expect(longTermDebtPatch(true, 'tio')).toBe('invalid')
    expect(longTermDebtPatch(false, '250 000')).toEqual({
      long_term_debt_over_five_years: null,
      long_term_debt_over_five_years_confirmed: true,
    })
  })

  it('stores the parent with its name, and a parent without a name as no answer yet', () => {
    const patch = parentCompanyPatch(true, { name: ' Moder AB ', orgNumber: '556677-8899', city: 'Lund' }, null)
    expect(patch).toEqual({
      parent_company_name: 'Moder AB',
      parent_company_org_number: '556677-8899',
      parent_company_city: 'Lund',
      parent_company_confirmed: true,
    })
    expectAccepted(patch)
    expect(parentCompanyPatch(true, { name: '', orgNumber: '', city: 'Lund' }, null)).toMatchObject({
      parent_company_name: null,
      parent_company_confirmed: false,
    })
    const no = parentCompanyPatch(false, { name: 'Moder AB', orgNumber: '', city: '' }, null)
    expect(no).toEqual({
      parent_company_name: null,
      parent_company_org_number: null,
      parent_company_city: null,
      parent_company_confirmed: true,
    })
    expectAccepted(no)
  })

  it('takes a whole number of employees, or nothing to count them from Löner', () => {
    expect(averageEmployeesPatch('3')).toEqual({ medelantal_anstallda_override: 3 })
    expect(averageEmployeesPatch(' ')).toEqual({ medelantal_anstallda_override: null })
    expect(averageEmployeesPatch('2,5')).toBe('invalid')
    expect(averageEmployeesPatch('-1')).toBe('invalid')
    expectAccepted(averageEmployeesPatch('0'))
  })

  it('asks for the amount of a Ja until one above zero is typed', () => {
    expect(longTermDebtNeedsAmount('')).toBe(true)
    expect(longTermDebtNeedsAmount('0')).toBe(true)
    expect(longTermDebtNeedsAmount('0,00')).toBe(true)
    expect(longTermDebtNeedsAmount('150 000')).toBe(false)
    // An amount that cannot be read is said to be wrong instead (longTermDebtPatch: 'invalid').
    expect(longTermDebtNeedsAmount('abc')).toBe(false)
  })
})

describe('the notes the questions print in', () => {
  it('finds each question by the title its note prints under', () => {
    expect(noteSubject({ title: 'Ställda säkerheter' })).toBe('securities_pledged')
    expect(noteSubject({ title: 'Medelantal anställda' })).toBe('average_employees')
    expect(noteSubject({ title: 'Koncernförhållanden' })).toBe('parent_company')
    expect(noteSubject({ title: 'Inventarier' })).toBeNull()
  })

  it('names the titles the report builder prints, so a renamed note fails here and not on screen', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'build-data.ts'), 'utf8')
    for (const title of [
      'Redovisnings- och värderingsprinciper',
      'Medelantal anställda',
      'Långfristiga skulder',
      'Ställda säkerheter',
      'Eventualförpliktelser',
      'Koncernförhållanden',
    ]) {
      expect(source).toContain(`title: '${title}'`)
    }
  })

  it('says where a note comes from', () => {
    const answers = notesAnswers(
      report({
        medelantal_anstallda_override: 2,
        from_registers: { securities_pledged: 'Pant', contingent_liabilities: null, parent_company: null },
      }),
    )
    expect(noteSource({ number: 2, title: 'Medelantal anställda', body: '' }, answers)).toBe('own_figure')
    expect(noteSource({ number: 3, title: 'Ställda säkerheter', body: 'Pant' }, answers)).toBe('register')
    expect(noteSource({ number: 4, title: 'Eventualförpliktelser', body: 'Inga.' }, answers)).toBe('answer')
    expect(
      noteSource({ number: 5, title: 'Inventarier', body: '', fixedAssets: [{ post: null, label: 'x', blocks: [], carrying: 0 }] }, answers),
    ).toBe('asset_register')
    expect(noteSource({ number: 1, title: 'Redovisnings- och värderingsprinciper', body: '' }, answers)).toBe('framework')
    expect(
      noteSource(
        { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'Egen', key: 'redovisningsprinciper', generated_body: 'Gen' },
        answers,
      ),
    ).toBe('own_text')
    expect(noteSource({ number: 6, title: 'Aktiekapital', body: '' }, answers)).toBeNull()
  })

  it('asks the four confirmations completeness checks for, and nothing else', () => {
    expect(Object.values(NOTES_QUESTION_CODES)).toEqual([
      'AR-NOTE-LONG-DEBT-UNCONFIRMED',
      'AR-NOTE-SECURITIES-UNCONFIRMED',
      'AR-NOTE-CONTINGENT-UNCONFIRMED',
      'AR-NOTE-PARENT-UNCONFIRMED',
    ])
    const completeness = readFileSync(join(__dirname, '..', '..', 'completeness.ts'), 'utf8')
    for (const code of Object.values(NOTES_QUESTION_CODES)) expect(completeness).toContain(`'${code}'`)
    expect(isNotesQuestionCode('AR-NOTE-PARENT-UNCONFIRMED')).toBe(true)
    expect(isNotesQuestionCode('AR-K3-DISCLOSURES-NOT-EVALUATED')).toBe(false)
  })

  it('asks for medelantal anställda in its own note, and does not say a missing figure is from Löner', () => {
    const completeness = readFileSync(join(__dirname, '..', '..', 'completeness.ts'), 'utf8')
    expect(completeness).toContain(`'${AVERAGE_EMPLOYEES_CODE}'`)
    expect(isNotesQuestionCode(AVERAGE_EMPLOYEES_CODE)).toBe(true)
    expect(flowIssueKind({ code: AVERAGE_EMPLOYEES_CODE })).toBe('question')
    const answers = notesAnswers(report())
    const note = (body: string) => ({ number: 2, title: 'Medelantal anställda', body })
    expect(noteSource(note('Under räkenskapsåret har medeltalet anställda uppgått till 2.'), answers)).toBe('payroll')
    expect(noteSource(note(MEDELANTAL_MISSING_NOTE), answers)).toBeNull()
  })
})
