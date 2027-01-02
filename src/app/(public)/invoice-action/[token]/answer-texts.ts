import { formatDate } from '@/lib/utils'
import type { ReminderResponseType } from '@/types'

/** Every text of the answer page's form, already worded in the customer's language by the server page. */
export interface InvoiceActionTexts {
  question: string
  questionHelp: string
  questionHelpWillPay: string
  paidOption: string
  paidHelp: string
  willPayOption: string
  willPayHelp: string
  willPayDate: string
  disputedOption: string
  disputedHelp: string
  notePaid: string
  noteDisputed: string
  send: string
  thanks: string
  thanksBody: string
  thanksBodyWillPay: string
  answeredPaid: string
  /** With {date} where the chosen day goes. */
  answeredWillPay: string
  answeredDisputed: string
  invoiceLabel: string
  errors: { LINK_INVALID: string; NOTE_TOO_LONG: string; DATE_INVALID: string; default: string }
}

export type AnsweredTexts = Pick<
  InvoiceActionTexts,
  'thanksBody' | 'thanksBodyWillPay' | 'answeredPaid' | 'answeredWillPay' | 'answeredDisputed'
>

/** What the thanks says: the customer's own answer, then what happens with the reminders. */
export function answeredText(texts: AnsweredTexts, response: ReminderResponseType | null, promisedOn: string | null): string {
  if (response === 'will_pay' && promisedOn) {
    return `${texts.answeredWillPay.replace('{date}', formatDate(promisedOn))} ${texts.thanksBodyWillPay}`
  }
  if (response === 'marked_paid') return `${texts.answeredPaid} ${texts.thanksBody}`
  if (response === 'disputed') return `${texts.answeredDisputed} ${texts.thanksBody}`
  return texts.thanksBody
}
