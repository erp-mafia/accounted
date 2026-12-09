/**
 * A question as the REST API hands it to the person answering it: what is
 * asked and by whom, the answer options, the records it rests on as readable
 * lines, and how it ended. The shape GET /api/v1/companies/{companyId}/questions
 * lists and the answer endpoint returns.
 */
import { z } from 'zod'
import type { QuestionWithEvidence } from './app-answer'
import { EVIDENCE_KINDS, QUESTION_CLOSE_REASONS, QUESTION_STATUSES } from './types'

export const CompanyQuestionEvidenceView = z.object({
  kind: z.enum(EVIDENCE_KINDS),
  record_id: z.string().describe('The record\'s id; an account number for kind account.'),
  found: z.boolean().describe('False when the company no longer holds the record.'),
  date: z.string().nullable().describe('ISO date (yyyy-MM-dd): the transaction, entry or invoice date, the day a document arrived or a fact was saved, today for an account.'),
  label: z.string().nullable().describe('What the record is called: the counterpart, the voucher (A113), the file name, the fact, the account number.'),
  detail: z.string().nullable().describe('A second, quieter part: the voucher\'s description, the invoice number, the account name.'),
  amount: z.number().nullable(),
  currency: z.string().nullable(),
})

export const CompanyQuestionView = z.object({
  question_id: z.string().uuid(),
  status: z.enum(QUESTION_STATUSES),
  question: z.string(),
  why: z.string().nullable(),
  options: z.array(z.object({ id: z.string(), label: z.string() })),
  asked_by: z.string().nullable().describe('Who asked, as the agent or the accounting firm that filed it is named; null when none was recorded.'),
  created_at: z.string(),
  evidence: z.array(CompanyQuestionEvidenceView),
  answer: z
    .object({
      option_id: z.string().nullable(),
      option_label: z.string().nullable(),
      text: z.string().nullable(),
    })
    .nullable()
    .describe('On an answered question: the option chosen (id and label) and the text written, each null when not given; all null when a saved fact alone answered it. Null on every other.'),
  close_reason: z.enum(QUESTION_CLOSE_REASONS).nullable().describe('On a closed question: dont_know, not_relevant, settled or withdrawn.'),
  ended_at: z.string().nullable().describe('When it was answered or closed; null while it is open.'),
})

export type CompanyQuestionViewOut = z.infer<typeof CompanyQuestionView>

export function toCompanyQuestionView({ question, evidence }: QuestionWithEvidence): CompanyQuestionViewOut {
  const chosen = question.answer_option ? question.options.find((option) => option.id === question.answer_option) : undefined
  return {
    question_id: question.question_id,
    status: question.status,
    question: question.question,
    why: question.why,
    options: question.options,
    asked_by: question.asked_by,
    created_at: question.created_at,
    evidence: evidence.map((line) => ({
      kind: line.kind,
      record_id: line.id,
      found: line.found,
      date: line.date,
      label: line.label,
      detail: line.detail,
      amount: line.amount,
      currency: line.currency,
    })),
    answer:
      question.status === 'answered'
        ? {
            option_id: question.answer_option,
            option_label: chosen?.label ?? null,
            text: typeof question.answer_text === 'string' && question.answer_text.trim() ? question.answer_text.trim() : null,
          }
        : null,
    close_reason: question.close_reason,
    ended_at: question.answered_at,
  }
}

/** The worked example the v1 endpoints document (OpenAPI, the accounted-api skill). */
export const COMPANY_QUESTION_VIEW_EXAMPLE: CompanyQuestionViewOut = {
  question_id: '6f1c2a40-0000-4000-8000-000000000001',
  status: 'open',
  question: 'Leverantören drog 4 990 kr den 3 november, mer än vanligt. Vad har ändrats?',
  why: 'Beloppet är dubbelt så stort som de tre månaderna före.',
  options: [
    { id: 'more_licenses', label: 'Fler licenser' },
    { id: 'annual', label: 'Årsbetalning' },
  ],
  asked_by: 'Claude (Anthropic)',
  created_at: '2026-11-19T08:00:00.000Z',
  evidence: [
    {
      kind: 'transaction',
      record_id: '1b2c3d4e-0000-4000-8000-000000000001',
      found: true,
      date: '2026-11-03',
      label: 'Programvaran AB',
      detail: null,
      amount: -4990,
      currency: 'SEK',
    },
  ],
  answer: null,
  close_reason: null,
  ended_at: null,
}
