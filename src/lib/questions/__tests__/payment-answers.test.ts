import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { answerFactContent, questionFactRef, questionOfFactRef } from '../answer-fact'
import { answersToBookedPayments, withoutAnswersToBookedPayments, type SavedAnswer } from '../payment-answers'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const OTHER_COMPANY = 'c0000000-0000-4000-8000-000000000002'
const QUESTION_ID = '70000000-0000-4000-8000-000000000001'
const PAYMENT = '80000000-0000-4000-8000-000000000001'
const PAYMENT_2 = '80000000-0000-4000-8000-000000000002'
const QUESTION = 'Kortköpet den 5 november saknar underlag. Vad var det?'

const fact = (over: Partial<SavedAnswer> = {}): SavedAnswer => ({
  id: 'fact-1',
  content: answerFactContent(QUESTION, 'Hotell', 'sv'),
  source_ref: questionFactRef(QUESTION_ID),
  is_pinned: false,
  ...over,
})
const question = (over: Record<string, unknown> = {}) => ({
  id: QUESTION_ID,
  company_id: COMPANY,
  status: 'answered',
  question: QUESTION,
  options: [],
  evidence: [{ kind: 'transaction', id: PAYMENT }],
  answer_option: null,
  answer_text: 'Hotell',
  fact_id: 'fact-1',
  ...over,
})
const payment = (over: Record<string, unknown> = {}) => ({ id: PAYMENT, company_id: COMPANY, is_booked: true, ...over })

async function settled(facts: SavedAnswer[], questions: Record<string, unknown>[], payments: Record<string, unknown>[]): Promise<string[]> {
  const { supabase } = createRowsMockSupabase({ company_questions: questions, transactions: payments })
  return [...(await answersToBookedPayments(supabase as unknown as SupabaseClient, COMPANY, facts))]
}

describe('answersToBookedPayments', () => {
  it('names the answer once its payment is booked, and not before', async () => {
    expect(await settled([fact()], [question()], [payment()])).toEqual(['fact-1'])
    expect(await settled([fact()], [question()], [payment({ is_booked: false })])).toEqual([])
  })

  it('reads an option chosen as it reads a written answer, in either language', async () => {
    const chosen = question({ options: [{ id: 'rent', label: 'Hyresdeposition' }], answer_option: 'rent', answer_text: null })
    expect(await settled([fact({ content: answerFactContent(QUESTION, 'Hyresdeposition', 'en') })], [chosen], [payment()])).toEqual(['fact-1'])
  })

  it('waits until every payment asked about is booked', async () => {
    const two = question({ evidence: [{ kind: 'transaction', id: PAYMENT }, { kind: 'transaction', id: PAYMENT_2 }] })
    expect(await settled([fact()], [two], [payment(), payment({ id: PAYMENT_2, is_booked: false })])).toEqual([])
    // A payment that is gone, or another company's, is not known to be booked.
    expect(await settled([fact()], [two], [payment()])).toEqual([])
    expect(await settled([fact()], [two], [payment(), payment({ id: PAYMENT_2, company_id: OTHER_COMPANY })])).toEqual([])
    expect(await settled([fact()], [two], [payment(), payment({ id: PAYMENT_2 })])).toEqual(['fact-1'])
  })

  it('keeps an answer that is about more than payments', async () => {
    for (const evidence of [[], [{ kind: 'account', id: '1686' }], [{ kind: 'transaction', id: PAYMENT }, { kind: 'fact', id: 'fact-0' }]]) {
      expect(await settled([fact()], [question({ evidence })], [payment()])).toEqual([])
    }
  })

  it('keeps a fact that was made to last: pinned, worded anew, or worded by an agent', async () => {
    expect(await settled([fact({ is_pinned: true })], [question()], [payment()])).toEqual([])
    expect(await settled([fact({ content: 'Alla hotell bokas som resekostnad.' })], [question()], [payment()])).toEqual([])
    expect(await settled([fact({ source_ref: null })], [question()], [payment()])).toEqual([])
    expect(await settled([fact()], [question({ answer_text: null })], [payment()])).toEqual([])
  })

  it('keeps the fact when the question is open again, names another fact or is another company\'s', async () => {
    for (const over of [{ status: 'open' }, { fact_id: 'fact-2' }, { company_id: OTHER_COMPANY }]) {
      expect(await settled([fact()], [question(over)], [payment()])).toEqual([])
    }
  })

  it('finds the fact the question names when two answers at once saved one each', async () => {
    const twin = fact({ id: 'fact-twin' })
    expect(await settled([fact(), twin], [question()], [payment()])).toEqual(['fact-1'])
    expect(await settled([twin, fact()], [question()], [payment()])).toEqual(['fact-1'])
  })

  it('reads nothing for a company whose facts answer no question', async () => {
    const mock = createTableMockSupabase({})
    const facts = [fact({ source_ref: null }), fact({ id: 'fact-2', source_ref: 'onboarding_question_1' }), fact({ id: 'fact-3', source_ref: 'question:not-an-id' })]
    expect(await withoutAnswersToBookedPayments(mock.supabase as never, COMPANY, facts)).toEqual(facts)
    expect(mock.tables()).toEqual([])
  })

  it('keeps every fact when a read fails, and does not throw', async () => {
    const broken = { data: null, error: { message: 'permission denied' } }
    for (const questions of [broken, { data: [question()], error: null }]) {
      const mock = createTableMockSupabase({ company_questions: questions, transactions: broken })
      expect(await withoutAnswersToBookedPayments(mock.supabase as never, COMPANY, [fact()])).toEqual([fact()])
    }
  })
})

describe('withoutAnswersToBookedPayments', () => {
  it('leaves only those answers out, in the order the facts came', async () => {
    const { supabase } = createRowsMockSupabase({ company_questions: [question()], transactions: [payment()] })
    const kept = [fact({ id: 'a', source_ref: null }), fact({ id: 'b', source_ref: null })]
    expect(await withoutAnswersToBookedPayments(supabase as unknown as SupabaseClient, COMPANY, [kept[0], fact(), kept[1]])).toEqual(kept)
  })
})

describe('questionOfFactRef', () => {
  it('reads the reference an answer saves, and nothing else', () => {
    expect(questionOfFactRef(questionFactRef(QUESTION_ID))).toBe(QUESTION_ID)
    for (const ref of [null, undefined, '', 'onboarding_question_1', 'question:', QUESTION_ID]) expect(questionOfFactRef(ref)).toBeNull()
  })
})
