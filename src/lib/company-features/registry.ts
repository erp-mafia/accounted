/**
 * The features that roll out per company, each under its key in the
 * company_features table and the environment allow-list that has switched it
 * on so far.
 *
 * A feature is on for a company when its variable names the company (or is
 * `*`) OR the company has an enabled row under the key in company_features
 * (rollout.ts: companyFeatureOn). The variables stay the default: with the
 * table empty every feature answers exactly as its variable says.
 *
 * The table's CHECK constraint (company_features_feature_key_check) holds the
 * same keys, so a key typed wrong is refused at write time;
 * tests/pg/company-features.pg.test.ts keeps the two lists equal. A new key
 * here needs a migration that redefines that constraint.
 *
 * Isomorphic: no server import, so a client module that imports a switch for
 * its constants still bundles.
 */

export interface CompanyFeature {
  /** The environment allow-list: comma-separated company ids, or `*` for every company. */
  readonly env: string
  /** The values of the variable that open the feature for every company. Default `*`. */
  readonly allTokens?: readonly string[]
  /** What the feature opens, for the operators who flip it. */
  readonly gates: string
}

export const COMPANY_FEATURES = {
  northmill_payments: {
    env: 'NORTHMILL_PAYMENT_COMPANY_IDS',
    allTokens: [],
    gates: 'Native Northmill payment signing on a configured self-hosted installation',
  },
  bolaget: {
    env: 'BOLAGET_COMPANY_IDS',
    gates: 'Bolaget: meetings, capital, owner tax, Avtal och åtaganden, the stock count, the loss register (and the registers)',
  },
  bolaget_registers: {
    env: 'BOLAGET_REGISTERS_COMPANY_IDS',
    gates: 'Bolaget registers alone: aktiebok, styrelse och firmateckning, verkliga huvudmän',
  },
  company_questions: {
    env: 'COMPANY_QUESTIONS_COMPANY_IDS',
    gates: 'The question list (Frågor), its routes, MCP doors and briefing part',
  },
  question_reply_reader: {
    env: 'QUESTION_REPLY_READER_COMPANY_IDS',
    gates: 'The outside reader of written replies to questions (also needs its URL and secret)',
  },
  arkiv: {
    env: 'ARKIV_COMPANY_IDS',
    gates: 'The Dokument section in the app',
  },
  arkiv_brain: {
    env: 'ARKIV_BRAIN_COMPANY_IDS',
    gates: 'Arkiv extraction: facts, agreements, findings, questions, the graph',
  },
  agents_page: {
    env: 'AGENTS_PAGE_COMPANY_IDS',
    gates: 'The Agenter page (/skills)',
  },
  agent_picture: {
    env: 'AGENT_PICTURE_COMPANY_IDS',
    gates: 'The agent picture on the Kontext view and its routes',
  },
  assistant_chat: {
    env: 'ASSISTANT_CHAT_COMPANY_IDS',
    // A list of the companies that keep the chat, never "everyone": `*` is no id.
    allTokens: [],
    gates: 'Keeps the built-in chat while ASSISTANT_CHAT_ENABLED is off, until ASSISTANT_CHAT_UNTIL',
  },
  support_assistant: {
    env: 'SUPPORT_ASSISTANT_COMPANY_IDS',
    gates: 'The assistant in the support dialog',
  },
  inkorg_v2: {
    env: 'INKORG_V2_COMPANY_IDS',
    gates: 'The new Inkorg page (/inkorg)',
  },
  booking_screen: {
    env: 'BOOKING_SCREEN_COMPANY_IDS',
    gates: 'Att bokföra and the booking screen (/bokfor)',
  },
  att_gora_list: {
    env: 'ATT_GORA_LIST_COMPANY_IDS',
    gates: 'Att bokföra as one list of what needs the person, grouped by the next step (where booking_screen is on too)',
  },
  hem_next_step: {
    env: 'HEM_NEXT_STEP_COMPANY_IDS',
    gates: 'Hem names the next step under its headline: approving what is prepared or letting the connected AI prepare is the page\'s button, connecting an AI and a weekly run are offers in the line',
  },
  hem_overview: {
    env: 'HEM_OVERVIEW_COMPANY_IDS',
    gates: 'Hem as an overview: what is urgent, one row to the Inkorg, blocks the person chooses, and the pages their own AI built (where the decision inbox is on too)',
  },
  booking_precedent: {
    env: 'BOOKING_PRECEDENT_COMPANY_IDS',
    gates: 'Bank row proposals led by how the counterparty was last booked',
  },
  salary_extra_runs: {
    env: 'SALARY_EXTRA_RUNS_COMPANY_IDS',
    gates: 'Several ordinary salary runs in one month',
  },
  autogiro: {
    env: 'AUTOGIRO_COMPANY_IDS',
    gates: 'Setting up Autogiro and writing files for Bankgirot',
  },
  digital_mailbox: {
    env: 'DIGITAL_MAILBOX_COMPANY_IDS',
    gates: 'Digital mailboxes: connecting one and sending through it',
  },
  google_mail_connect: {
    env: 'GOOGLE_MAIL_CONNECT_COMPANY_IDS',
    gates: 'Starting a Gmail consent on the hosted app',
  },
  mail_reader: {
    env: 'MAIL_READER_COMPANY_IDS',
    // `*` opens it for every company. The switch only makes reading
    // possible: a mailbox is read once the person who connected it agreed
    // (reader_consented_at: connecting a new mailbox, or the switch on Vägar in).
    gates: 'Reading the company\'s connected Gmail mailboxes whose owner consented (the mail reader cron and Gmail push, through Connect\'s mail family), their business mail filed into the Inkorg; connecting a new mailbox gives that consent',
  },
  inflow_sorter: {
    env: 'INFLOW_SORTER_COMPANY_IDS',
    // `*` opens it for every company: it rolled out one company at a time (Arcim, then ten) before
    // it went to everyone on 2026-12-23.
    gates: 'The inflow sorter writing its decision on each inbox item as the reading lands: an exact reminder or copy linked to its supplier invoice, a letter to handle as a task in Att göra (Hantera), and the lists reading those decisions',
  },
  receipt_hunt: {
    env: 'RECEIPT_HUNT_COMPANY_IDS',
    // The cron walks the listed companies; there is no "every company" run.
    allTokens: [],
    gates: 'The daily receipt hunt (the cron that pairs card purchases with underlag)',
  },
  signing: {
    env: 'SIGNING_ENABLED',
    allTokens: ['*', '1', 'true'],
    gates: 'BankID document signing (signing requests, /signera)',
  },
  signing_arsredovisning: {
    env: 'SIGNING_ARSREDOVISNING_ENABLED',
    allTokens: ['*', '1', 'true'],
    gates: 'The board\'s BankID signatures on a locked årsredovisning (on top of signing)',
  },
  annual_report_flow: {
    env: 'ANNUAL_REPORT_FLOW_COMPANY_IDS',
    gates: 'The årsredovisning as nine steps, one at a time, at /bookkeeping/year-end/arsredovisning (off: the single long page)',
  },
  k3_arsredovisning: {
    env: 'K3_ARSREDOVISNING_COMPANY_IDS',
    // Named companies only: K3 opens for every company through its release
    // flags (NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED, NEXT_PUBLIC_K3_IXBRL_ENABLED).
    allTokens: [],
    gates: 'K3 årsredovisning as if NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED and NEXT_PUBLIC_K3_IXBRL_ENABLED were on, for the company alone: a final K3 report (lock, BankID signatures, paper) and its K3 iXBRL document. Direct filing of K3 stays behind the global flags',
  },
  income_tax_filing: {
    env: 'INCOME_TAX_FILING_COMPANY_IDS',
    gates: 'Sending the INK2 or INK3 to the company\'s eget utrymme at Skatteverket from the declaration page, and the status read back (where SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL is set)',
  },
  open_payments: {
    env: 'OPENPAYMENTS_COMPANY_IDS',
    gates: 'Bank payments through Open Payments, whatever the plan (unset variable: the paid plan decides)',
  },
  open_payments_cross_border: {
    env: 'OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS',
    gates: 'Payments abroad through Open Payments',
  },
  open_payments_reading: {
    env: 'OPENPAYMENTS_READING_COMPANY_IDS',
    gates: 'Reading the bank through Open Payments, whatever the plan',
  },
  open_payments_uncovered_banks: {
    env: 'OPENPAYMENTS_UNCOVERED_PILOT_COMPANY_IDS',
    // Named companies only: a bank on the coverage list is never opened for everyone at once.
    allTokens: [],
    gates: 'Connecting a bank the coverage list holds back, through Open Payments',
  },
  collections_pilot: {
    env: 'COLLECTIONS_PILOT_COMPANIES',
    gates: 'Starting collections work (with COLLECTIONS_ENABLED, the plan and the activation)',
  },
  inbox_supplier_invoice_proposals: {
    env: 'INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS',
    gates: 'A complete inbox reading of a supplier invoice staged as a proposal in Att godkänna',
  },
  supplier_payment_auto_book: {
    env: 'SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS',
    gates: 'An outgoing bank row naming one open supplier invoice by OCR, for exactly what is left, booked as its payment',
  },
  linked_documents: {
    env: 'LINKED_DOCUMENTS_COMPANY_IDS',
    gates: 'A mail with no file that links to its invoice (Stripe, Billogram, fakturan.nu) filed by the invoice fetched from the link, not by the mail text',
  },
  inbox_one_question: {
    env: 'INBOX_ONE_QUESTION_COMPANY_IDS',
    gates: 'One model question per arriving inbox document (lib/operations/inbox-question.ts) deciding whose it is and whether the company has it already, in place of the no-document, copy, private and whose checks; on only where the inflow sorter is',
  },
  inbox_recheck_open_mail: {
    env: 'INBOX_RECHECK_OPEN_MAIL_COMPANY_IDS',
    gates: 'A one-time re-check of the open inbox items that arrived before it was switched on (invoice-inbox lib/recheck-open-mail.ts): the arrival check run once on each; switched on per company, never with `*`, and off again when it is done',
  },
} as const satisfies Record<string, CompanyFeature>

export type CompanyFeatureKey = keyof typeof COMPANY_FEATURES

export const COMPANY_FEATURE_KEYS = Object.keys(COMPANY_FEATURES) as CompanyFeatureKey[]

export function isCompanyFeatureKey(value: string): value is CompanyFeatureKey {
  return Object.prototype.hasOwnProperty.call(COMPANY_FEATURES, value)
}
