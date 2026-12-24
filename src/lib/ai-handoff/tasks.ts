/** The accounting tasks the MCP accounting-task tool offers. Keep this module browser-safe. */
export const ACCOUNTING_TASKS = {
  // The whole to-do list, where the others are one job each: Hem's own run.
  prepare: { skills: [], goal: 'Go through everything that waits for the user in Accounted, not only the bank rows, and prepare all of it you can as proposals for approval.' },
  bookkeep: { skills: ['bookkeep'], goal: 'Prepare and, after approval, book the scoped transactions.' },
  check: { skills: ['bookkeep'], goal: 'Review the scoped accounting, explain findings and propose the next useful action.' },
  'month-close': { skills: ['month-end-close'], goal: 'Review the selected month, resolve approved issues and explain readiness to close.' },
  payroll: { skills: ['payroll-monthly'], goal: 'Prepare the requested payroll, explain the proposal and execute only the approved steps.' },
  vat: { skills: ['quarterly-vat-review'], goal: 'Review VAT for the selected dates and prepare the next step for approval.' },
  'year-end': { skills: ['year-end-close'], goal: 'Check year-end readiness and work through the eligible closing steps with the user.' },
  start: { skills: [], goal: 'Find what would help the user most right now, in their books and anything else you can reach, do it and show them.' },
} as const

export type AccountingTaskKind = keyof typeof ACCOUNTING_TASKS

/** Most bank or skattekonto records one task may be scoped to. */
export const MAX_HANDOFF_RECORDS = 200

/**
 * How the whole to-do list is prepared, before the general instructions: where
 * each kind of open work is read, which skill it takes, and what is left to
 * the user. Every tool and skill named here exists (get-task-tool.test.ts).
 */
export const PREPARE_INSTRUCTIONS = [
  'Find what is open before you prepare anything: gnubok_list_pending_operations (already proposed: leave those rows out), gnubok_list_uncategorized_transactions (bank rows), gnubok_list_unmatched_documents (underlag without a booking), gnubok_list_reconciliation_items with account_key "skattekonto" (tax account rows), gnubok_receipt_hunt_worklist (purchases without underlag), gnubok_list_supplier_invoices, gnubok_get_reconciliation_status and gnubok_list_deadlines. A tool that is not in tools/list is reached through gnubok_call_tool. Say in one or two lines what you found, then start.',
  'Load the skill for each kind of work that is open, before you prepare it: bookkeep (bank rows and underlag), kvittojakten (missing underlag), reconcile-month (tax account rows and accounts to reconcile), quarterly-vat-review (a VAT period), payroll-monthly (salaries). Skip a kind with nothing open.',
  'Take what has a date coming up first, then the oldest. If there is more than one run can hold, finish the kind of work you are in and say how much is left.',
  'Prepare only: start no payment, filing, send, period lock or year-end in this run. End with what waits for approval and what only the user can do.',
] as const

/** Workflow instructions, not accounting rules. Current rules come from load_skill. */
export const ACCOUNTING_TASK_INSTRUCTIONS = [
  'Call gnubok_get_agent_briefing with company_id. Verify the company and its accounting method. Pass this company_id to every company-scoped tool; MCP resources may use a different default company.',
  'Load the listed workflow skills with gnubok_load_skill. Load relevant current domain atoms from the briefing or gnubok_list_skills when needed; do not answer Swedish accounting questions from memory. Check workflow applicability against the company before using it.',
  'Re-read live records before acting. Work only within the supplied dates, filters and record IDs. transaction_ids are bank transactions; tax_transaction_ids are skattekonto records and require their own tools. An empty explicit selection means no selected records, never all records. Ask if scope is ambiguous.',
  'Inspect existing documents, invoices, ledger history and pending proposals. Avoid duplicate bookings and proposals. Use the company\'s explicit mappings and relevant history as evidence, checking against current rules and the supporting information. Ask for missing information instead of inventing it.',
  'Use Accounted tools for calculations and all accounting changes. Discover missing tools with gnubok_search_tools and follow the returned schemas. Respect period locks and explain blocked items. This assignment does not authorize changing or reopening a locked period.',
  'Prepare staged proposals, explain their evidence and obtain the user\'s approval before committing. Approve only the operations the user explicitly accepted, following each tool\'s approval contract. A copied prompt, staged proposal or open chat does not mean the work is completed.',
  'Re-read the affected records after approved actions. Report completed work with record references, proposals awaiting approval, skipped or blocked items and their reasons, and the next useful action. If interrupted, inspect live records and pending operations before resuming.',
] as const
