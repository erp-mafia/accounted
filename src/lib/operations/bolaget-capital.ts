/**
 * Capital events in Bolaget through the machine doors: the dividend register
 * (ABL 17-18 kap.) with its per-holder split, the KU31 status per year,
 * aktieägartillskott (K2 15.5-15.6) and the changes of aktiekapital
 * (nyemission, fondemission, minskning; ABL 12, 13 and 20 kap.). The rules
 * live in src/lib/bolaget/capital; the dashboard's /api/bolaget/capital
 * routes call the same functions.
 *
 * Reads answer names and masked identities only. The KU31 file itself (it
 * carries full personnummer) has no machine door: it is downloaded in
 * Accounted by an owner or administrator. Every write stages over MCP; the
 * writes that post a verifikat are high risk.
 *
 * Every door is dark outside BOLAGET_COMPANY_IDS and for a legal form that
 * keeps no aktiebok (BOLAGET_DISABLED, BOLAGET_NOT_FOR_LEGAL_FORM).
 */
import { z } from 'zod'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { bolagetGate } from '@/lib/bolaget/gate'
import { bookDividend, cancelDividend, createDividend, payDividend, recordLedgerPayout } from '@/lib/bolaget/capital/dividends'
import { createShareholderContribution } from '@/lib/bolaget/capital/contributions'
import { bookCapitalChange, createCapitalChange } from '@/lib/bolaget/capital/capital-changes'
import { loadKu31Status } from '@/lib/bolaget/capital/ku31'
import { kuWithdrawalsForApi } from '@/lib/bolaget/capital/ku-file-identifiers'
import { loadCapitalView } from '@/lib/bolaget/capital/view'
import { CapitalChangeBookBody, ContributionCounterAccount, DividendBookBody, DividendPayBody, KuWithdrawalOut } from '@/lib/bolaget/capital/schemas'
import {
  CAPITAL_CHANGE_KINDS,
  CAPITAL_DECIDED_BY,
  CONTRIBUTION_KINDS,
  DIVIDEND_DECIDED_BY,
  DIVIDEND_SOURCE_ACCOUNTS,
  FONDEMISSION_SOURCE_ACCOUNTS,
  MINSKNING_PURPOSES,
  RECORD_DATE_BASES,
} from '@/lib/bolaget/capital/types'
import { formatCurrency } from '@/lib/utils'
import { defineOperation, type OperationContext, type OperationOutcome } from './types'
import { stagedTitle, mapTitleText } from '@/lib/pending-operations/staged-title'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

async function gated<T>(ctx: OperationContext, run: () => Promise<OperationOutcome<T>>): Promise<OperationOutcome<T>> {
  const code = await bolagetGate(ctx.supabase, ctx.companyId)
  if (code) return { ok: false, code }
  return run()
}

const GATE_CODES = ['BOLAGET_DISABLED', 'BOLAGET_NOT_FOR_LEGAL_FORM']
const UUID = z.string().uuid()
const AMOUNT = z.number().positive().max(1e12)
const NAME = z.string().trim().min(1).max(200)
const PARTY_KIND = z.enum(['person', 'company'])
// A Swedish org number for a company. A personnummer is refused: it is entered in Accounted only.
const ORG = z.string().trim().max(20)
const NOTE = z.string().trim().max(2000)

// ── Outputs ──────────────────────────────────────────────────────────

const HolderOut = z.object({
  party_id: z.string(),
  name: z.string(),
  kind: PARTY_KIND,
  identity: z.string().nullable().describe('Masked personnummer (XXXXXXXX-1234) or org number.'),
  has_personnummer: z.boolean().nullable().describe('A person whose personnummer is on file (needed for KU31); null for a company.'),
})

const CapitalEventsOut = z.object({
  dividends: z.array(
    z.object({
      dividend_id: z.string(),
      decided_on: z.string(),
      decided_by: z.enum(DIVIDEND_DECIDED_BY),
      origin: z.enum(['register', 'ledger']),
      status: z.enum(['decided', 'booked', 'paid', 'cancelled']),
      unposted_step: z.enum(['decision', 'payout']).nullable().describe('Set while status is ahead of the ledger: the booking (decision) or the payout was started but no verifikat is posted. Do the step again after 15 minutes, or cancel the dividend.'),
      amount_per_share: z.number().nullable(),
      total_amount: z.number(),
      record_date: z.string().describe('The day whose aktiebok decides who receives the dividend.'),
      record_date_basis: z.enum(RECORD_DATE_BASES),
      payment_date: z.string().describe('The betalningsdag (ABL 18:3); its year is the KU31 inkomstår.'),
      paid_on: z.string().nullable(),
      source_account: z.string().nullable(),
      prudence_confirmed: z.boolean(),
      decision_id: z.string().nullable(),
      decision_entry_id: z.string().nullable(),
      payout_entry_id: z.string().nullable(),
      note: z.string().nullable(),
      holders: z.array(HolderOut.extend({ share_count: z.number().int(), amount: z.number() })),
    }),
  ),
  contributions: z.array(
    z.object({
      shareholder_contribution_id: z.string(),
      kind: z.enum(CONTRIBUTION_KINDS).describe('contribution or repayment.'),
      party_id: z.string(),
      name: z.string(),
      holder_kind: PARTY_KIND,
      identity: z.string().nullable(),
      has_personnummer: z.boolean().nullable(),
      promised_on: z.string(),
      amount: z.number(),
      conditional: z.boolean(),
      repays_contribution_id: z.string().nullable(),
      decided_on: z.string().nullable(),
      decided_by: z.string().nullable(),
      decision_id: z.string().nullable(),
      counter_account: z.string().nullable().describe('Null when origin is ledger.'),
      journal_entry_id: z.string().nullable(),
      status: z.enum(['registered', 'booked', 'cancelled']),
      origin: z.enum(['register', 'ledger']).describe('ledger: in the ledger before it was entered here (already_booked), so it names no verifikat.'),
      note: z.string().nullable(),
    }),
  ),
  capital_changes: z.array(
    z.object({
      capital_change_id: z.string(),
      kind: z.enum(CAPITAL_CHANGE_KINDS),
      kind_label: z.string(),
      decided_on: z.string(),
      decided_by: z.enum(CAPITAL_DECIDED_BY),
      decision_id: z.string().nullable(),
      share_count: z.number().int(),
      share_capital_amount: z.number(),
      price_per_share: z.number().nullable(),
      premium_amount: z.number(),
      premium_bound_amount: z.number().describe('Of the överkurs, the part in the bunden överkursfond (2087); the rest is fri (2097).'),
      source_account: z.string().nullable(),
      purpose: z.string().nullable(),
      target_account: z.string().nullable(),
      registered_on: z.string().nullable(),
      stamma_approved_on: z.string().nullable().describe('A nyemission the board decided: the day the stämma approved or authorised it.'),
      payment_entry_id: z.string().nullable(),
      registration_entry_id: z.string().nullable(),
      status: z.enum(['decided', 'registered', 'cancelled']),
      allotments: z.array(
        z.object({
          party_id: z.string().nullable(),
          name: z.string(),
          share_count: z.number().int(),
          amount: z.number(),
          share_register_event_id: z.string().nullable(),
        }),
      ),
      note: z.string().nullable(),
    }),
  ),
})

const LedgerPayoutOut = z.object({
  journal_entry_id: z.string(),
  voucher: z.string(),
  entry_date: z.string(),
  description: z.string(),
  amount: z.number(),
  account: z.string().describe('The account the payout was taken from: 2898, or the eget kapital account(s) it was paid straight from (2091, 2098).'),
})

const Ku31StatusOut = z.object({
  income_year: z.number().int(),
  deadline: z.string(),
  schema_version: z.string(),
  file_supported: z.boolean().describe('Accounted makes the file for this inkomstår (Skatteverket schema 12.0 is for 2026).'),
  dividends: z.array(
    z.object({ dividend_id: z.string(), decided_on: z.string(), payment_date: z.string(), status: z.string(), total_amount: z.number(), origin: z.string() }),
  ),
  unbooked_dividends: z.number().int(),
  ledger_payouts: z
    .array(LedgerPayoutOut)
    .describe('Payouts in the ledger in the year (posted verifikat debiting 2898) without recipients in the register: they block the file (KU31_LEDGER_PAYOUT) until who received them is recorded (gnubok_record_ledger_dividend, or Bolaget, Kapital in Accounted).'),
  equity_payouts: z
    .array(LedgerPayoutOut)
    .describe('Payouts in the year straight from eget kapital (a posted verifikat debiting 2091 or 2098 with every credit on an asset, no 2898) without recipients in the register: a warning (KU31_EQUITY_PAYOUT), not a blocker, since such a verifikat can also be another value transfer or a correction. When it is a dividend, record who received it with gnubok_record_ledger_dividend and it is in the file.'),
  recipients: z.array(
    z.object({
      party_id: z.string(),
      name: z.string(),
      kind: PARTY_KIND,
      identity: z.string().nullable(),
      amount: z.number(),
      reported_amount: z.number().int().describe('Field 574: whole kronor, öre dropped.'),
      reported: z.boolean(),
      reason: z.enum(['legal_person', 'foreign_resident', 'personnummer_missing']).nullable().describe('foreign_resident: taxed by kupongskatt, not KU31.'),
    }),
  ),
  withdrawals: z
    .array(KuWithdrawalOut)
    .describe('Kontrolluppgifter an earlier downloaded KU31 file carried that the registers no longer give (a cancelled dividend, a recipient gone, a corrected personnummer): the next file withdraws each with a borttag (field 205), unless an owner or administrator said that file was never filed.'),
  famansforetag: z.boolean().nullable().describe('The confirmed answer: field 061 (true) or 062 (false). Null until answered in Accounted.'),
  famansforetag_derivation: z.object({ derived: z.boolean(), top_four_votes_pct: z.number(), holders: z.number().int() }),
  contact: z.object({ name: z.string().nullable(), phone: z.string().nullable(), email: z.string().nullable() }),
  last_generated_at: z.string().nullable(),
  blockers: z.array(z.object({ code: z.string(), message_sv: z.string(), party_id: z.string().optional() })),
  warnings: z
    .array(z.object({ code: z.string(), message_sv: z.string(), vouchers: z.string().optional().describe('KU31_UNPAID_DIVIDEND: the verifikat it is about.'), amount: z.number().optional().describe('KU31_UNPAID_DIVIDEND: what was unpaid of them when the year ended.') }))
    .describe('What the file leaves out without blocking it. KU31_EQUITY_PAYOUT: payouts straight from eget kapital without recipients (equity_payouts). KU31_UNPAID_DIVIDEND, once the year has ended: dividends decided on 2898 in it that belong to none the register has for the year, unpaid when it ended. KU31_REPAYMENT_NOT_INCLUDED: a minskning av aktiekapitalet för återbetalning registered in the year, which Skatteverket wants on KU31 (without indragning) or KU32 (inlösen); Accounted does not report it yet.'),
  ready: z.boolean(),
})

// ── Reads ────────────────────────────────────────────────────────────

export const capitalEventsGet = defineOperation({
  id: 'capital-events.get',
  kind: 'read',
  scope: 'companies:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Read the capital events: dividends with the split per holder, aktieägartillskott, and nyemission, fondemission and minskning.',
    description:
      'Every dividend from the stämma decision to the payout (status decided, booked, paid) with each holder\'s part from the aktiebok on the decisive day; every aktieägartillskott, villkorat or not, and its repayments; every change of aktiekapital with its registration. Names and masked identities only.',
    useWhen: 'You need what was paid to whom, the dividends of a year, or whether an emission is registered and paid.',
    doNotUseFor: 'The aktiebok (GET /share-register) or the KU31 status of a year (GET /ku31/{year}).',
    pitfalls: ['A dividend with status decided is not booked yet: nothing is in the ledger.', 'has_personnummer false means KU31 cannot be made until the personnummer is added in Accounted.'],
    example: { response: { data: { dividends: [{ dividend_id: '4d1e…', decided_on: '2026-05-01', status: 'paid', total_amount: 100000, holders: [{ name: 'Anna Ek', amount: 100000 }] }], contributions: [], capital_changes: [] }, meta: META } },
  },
  input: z.object({}),
  output: CapitalEventsOut,
  errorCodes: [...GATE_CODES],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/capital-events' },
  mcp: {
    name: 'gnubok_get_capital_events',
    title: 'Get Capital Events',
    description: 'Read dividends (split per holder, status, verifikat), aktieägartillskott and nyemission, fondemission and minskning, with names and masked identities.',
    visibility: 'search',
    keywords: ['utdelning', 'vinstutdelning', 'aktieutdelning', 'aktieägartillskott', 'nyemission', 'fondemission', 'minskning aktiekapital', 'kapital'],
  },
  run: (ctx) => gated(ctx, async () => ({ ok: true, data: await loadCapitalView(ctx) })),
})

export const ku31StatusGet = defineOperation({
  id: 'ku31.status.get',
  kind: 'read',
  scope: 'companies:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Read the KU31 status of an inkomstår: who received a dividend, what is reported, what still blocks the file.',
    description:
      'The dividends with a betalningsdag in the year (booked or paid), each recipient with the amount and the whole kronor field 574 reports, who is left out (Swedish legal persons), the fåmansföretag answer (field 061 or 062) and the blockers. The file itself is downloaded in Accounted by an owner or administrator: it carries personnummer.',
    useWhen: 'Before 31 January, to see whether KU31 for last year can be filed and what is missing.',
    doNotUseFor: 'Getting the file: there is no machine door for it.',
    pitfalls: [
      'KU31_PERSONNUMMER_MISSING: the person\'s personnummer is added in Accounted (Aktiebok), never through the API.',
      'A recipient with reason foreign_resident is taxed by kupongskatt and left out of the file without blocking it.',
      'KU31_UNBOOKED_DIVIDEND: a dividend with a betalningsdag in the year is only decided; book or cancel it first. One recorded from the ledger and saved by half is refused by the booking: cancel it and record the recipients again.',
      'KU31_LEDGER_PAYOUT: a payout on 2898 in the year (ledger_payouts) has no recipients; gnubok_record_ledger_dividend stages who received it, starting from the aktiebok\'s split (or Bolaget, Kapital in Accounted). Not when it pays a dividend decided in the register (gnubok_create_dividend), such as one transfer in December with the rest in January: that dividend is in KU31 already and would be in it twice.',
      'KU31_EQUITY_PAYOUT (a warning): a verifikat debits 2091 or 2098 against an asset (equity_payouts) and no dividend names it. Ask whether it was a dividend not already in the register; if so, record who received it with gnubok_record_ledger_dividend, or the file leaves it out.',
      'KU31_UNPAID_DIVIDEND (a warning): a verifikat moved fritt eget kapital to 2898 in the year, it belongs to no dividend the register has for the year, and all or part of it was unpaid when the year ended. Ask when it could be drawn: that is the year it is income, paid or not (IL 42 kap. 12 §), usually the day of the bolagsstämma. In this year and paid since: record who received it on its payout with gnubok_record_ledger_dividend, decided_on being the day it was decided and paid_on the day it could be drawn, in this year; already recorded with days in a later year, cancel that record and record it again. In this year and still unpaid: the file leaves it out, so the company reports it by hand.',
    ],
    example: { response: { data: { income_year: 2026, deadline: '2027-02-01', ready: false, blockers: [{ code: 'KU31_FAMANS_UNANSWERED', message_sv: 'Svara på om bolaget är ett fåmansföretag...' }] }, meta: META } },
  },
  input: z.object({ income_year: z.coerce.number().int().min(2000).max(2099).describe('The inkomstår, e.g. 2026.') }),
  output: Ku31StatusOut,
  errorCodes: [...GATE_CODES],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/ku31/:year', pathParams: { year: 'income_year' } },
  mcp: {
    name: 'gnubok_get_ku31_status',
    title: 'Get KU31 Status',
    description: 'Read KU31 for an inkomstår: dividends paid, recipients and amounts (masked identity), the fåmansföretag answer and what blocks the file. The file is downloaded in Accounted only.',
    visibility: 'search',
    keywords: ['ku31', 'kontrolluppgift utdelning', 'kontrolluppgifter', 'fåmansföretag', 'utdelning kontrolluppgift'],
  },
  run: (ctx, input) =>
    gated(ctx, async () => {
      const status = await loadKu31Status(ctx, input.income_year)
      return { ok: true, data: { ...status, withdrawals: kuWithdrawalsForApi(status.withdrawals) } }
    }),
})

// ── Writes ───────────────────────────────────────────────────────────

const DividendIn = z
  .object({
    decided_on: saneIsoDateSchema.describe('The day the bolagsstämma decided the dividend (YYYY-MM-DD).'),
    decided_by: z.enum(DIVIDEND_DECIDED_BY).describe('arsstamma or extra_stamma: only a stämma decides a dividend (ABL 18:1).'),
    decision_id: UUID.nullish().describe('The stämma decision, when recorded in Accounted.'),
    document_id: UUID.nullish().describe('The minutes in the archive.'),
    amount_per_share: z.number().positive().max(1e9).nullish().describe('Amount per share in SEK (ABL 18:3). Give this or total_amount.'),
    total_amount: AMOUNT.nullish().describe('Or the total to split in proportion to the shares.'),
    share_class_ids: z.array(UUID).max(20).nullish().describe('The classes paid on; all when omitted.'),
    record_date_basis: z.enum(RECORD_DATE_BASES).nullish().describe('Which day\'s aktiebok decides the recipients: decision_date (default), payment_date or other.'),
    record_date: saneIsoDateSchema.nullish().describe('With record_date_basis other: that day.'),
    payment_date: saneIsoDateSchema.nullish().describe('The betalningsdag the stämma set (ABL 18:3); the decision day when omitted.'),
    prudence_confirmed: z.boolean().nullish().describe('The board assessed the försiktighetsregel (ABL 17:3 second paragraph).'),
    note: NOTE.nullish(),
  })
  .strict()

const DividendCreatedOut = z.object({
  dividend_id: z.string(),
  status: z.enum(['decided', 'booked', 'paid', 'cancelled']),
  total_amount: z.number(),
  record_date: z.string(),
  payment_date: z.string(),
  distributions: z.array(z.object({ party_id: z.string(), share_count: z.number().int(), amount: z.number() })),
})

export const dividendsCreate = defineOperation({
  id: 'dividends.create',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Record a dividend decided by the bolagsstämma and split it over the holders of the aktiebok.',
    description:
      'Records the decision (amount per share or a total, betalningsdag, which day decides the recipients) and one part per holder from the aktiebok on that day, rounded to the öre (a total is split by largest remainder). Checks it against fritt eget kapital on the last balance sheet less later transfers (ABL 17:3) and warns. Nothing is booked: book it with POST /dividends/{id}/book. Dry-runnable.',
    useWhen: 'The stämma decided a dividend.',
    doNotUseFor: 'Booking (POST /dividends/{id}/book) or a dividend already in the ledger before the aktiebok existed (the "who received" step in Accounted).',
    pitfalls: [
      'DIVIDEND_NO_HOLDERS: the aktiebok has no holders on the decisive day; register the shares first.',
      'A warning DIVIDEND_EXCEEDS_FREE_EQUITY means booking will be refused (ABL 17:3).',
      'DIVIDEND_ABOVE_BOARD_PROPOSAL: an årsstämma dividend above the board\'s proposal recorded in the årsredovisning (ABL 18:1).',
    ],
    example: {
      request: { decided_on: '2026-05-01', decided_by: 'arsstamma', amount_per_share: 100, payment_date: '2026-05-15', prudence_confirmed: true },
      response: { data: { dividend_id: '4d1e…', status: 'decided', total_amount: 100000, record_date: '2026-05-01', payment_date: '2026-05-15', distributions: [{ party_id: '9c1e…', share_count: 1000, amount: 100000 }] }, meta: META },
    },
  },
  input: DividendIn,
  output: DividendCreatedOut,
  errorCodes: [...GATE_CODES, 'DIVIDEND_NO_HOLDERS', 'DIVIDEND_ABOVE_BOARD_PROPOSAL', 'BOLAGET_DATES_INVALID', 'SHARE_REGISTER_AVSTAMNINGSBOLAG', 'VALIDATION_ERROR'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/dividends' },
  mcp: {
    name: 'gnubok_create_dividend',
    title: 'Create Dividend',
    description: 'Stage a dividend the stämma decided: per share or a total, betalningsdag, split per holder from the aktiebok, checked against fritt eget kapital. Nothing is booked until gnubok_book_dividend.',
    visibility: 'search',
    keywords: ['utdelning', 'vinstutdelning', 'aktieutdelning', 'besluta utdelning', 'årsstämma utdelning'],
    stage: {
      pendingType: 'create_dividend',
      title: (input) => mapTitleText(stagedTitle('create_dividend')`Utdelning beslutad ${typeof input.decided_on === 'string' ? input.decided_on : ''}`, (text) => text.trim()),
      extras: () => ({ next: { description: 'After approval, book the decision with gnubok_book_dividend (dividend_id from the result).', tool: 'gnubok_book_dividend' } }),
    },
  },
  run: (ctx, input, { dryRun }) => gated(ctx, () => createDividend(ctx, input, { dryRun })),
})

export const dividendsBook = defineOperation({
  id: 'dividends.book',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Book a decided dividend: D 2098 (or 2091) / K 2898 on the decision day, and freeze the split per holder.',
    description:
      'Posts the decision through the bookkeeping engine on the decision day: debit 2098 Vinst eller förlust från föregående år while it holds the amount, else 2091 Balanserat resultat, credit 2898 Outtagen vinstutdelning. The split is refreshed from the aktiebok once more and then frozen. Refused above the fritt eget kapital on the latest adopted balance sheet (ABL 17:3), with no balance sheet before the decision in the books, and in a locked period. Dry-runnable.',
    useWhen: 'A dividend is recorded with status decided.',
    doNotUseFor: 'The payout (POST /dividends/{id}/pay).',
    pitfalls: [
      'DIVIDEND_EXCEEDS_FREE_EQUITY: lower the dividend; the stämma must decide again.',
      'DIVIDEND_STATUS_INVALID with origin ledger: the dividend is in the ledger already and its record was saved by half; cancel it and record who received it again.',
      'DIVIDEND_STEP_PERIOD_LOCKED: an earlier call stopped halfway and the fiscal year was locked since; the user unlocks it first.',
      'DIVIDEND_STEP_IN_PROGRESS: an earlier call claimed this step and posted nothing yet; wait 15 minutes and call again with a new Idempotency-Key, which books it once.',
      'DIVIDEND_VOUCHER_UNLINKED: a posted verifikat no dividend names seems to be this decision; reverse it first, or leave the dividend as it is.',
      'CAPITAL_EQUITY_UNCHECKED: no balance sheet before the decision is in the books; enter the earlier year or its opening balances first.',
      'DIVIDEND_FOREIGN_HOLDER: a recipient is resident abroad (a foreign address or a foreign id in the aktiebok); kupongskatt is not handled, so the dividend is not booked in Accounted.',
      'A locked or closed period refuses the posting; the decision day decides the period.',
    ],
    example: { request: { dividend_id: '4d1e…' }, response: { data: { dividend_id: '4d1e…', status: 'booked', decision_entry_id: '7a2b…', source_account: DIVIDEND_SOURCE_ACCOUNTS[0], total_amount: 100000 }, meta: META } },
  },
  input: DividendBookBody.extend({ dividend_id: UUID }).strict(),
  output: z.object({
    dividend_id: z.string(),
    status: z.enum(['decided', 'booked', 'paid', 'cancelled']),
    decision_entry_id: z.string(),
    source_account: z.enum(DIVIDEND_SOURCE_ACCOUNTS),
    total_amount: z.number(),
  }),
  errorCodes: [...GATE_CODES, 'DIVIDEND_NOT_FOUND', 'DIVIDEND_STATUS_INVALID', 'DIVIDEND_STEP_IN_PROGRESS', 'DIVIDEND_STEP_PERIOD_LOCKED', 'DIVIDEND_VOUCHER_UNLINKED', 'DIVIDEND_EXCEEDS_FREE_EQUITY', 'CAPITAL_EQUITY_UNCHECKED', 'DIVIDEND_ABOVE_BOARD_PROPOSAL', 'DIVIDEND_FOREIGN_HOLDER', 'DIVIDEND_NO_HOLDERS', 'CAPITAL_NO_OPEN_PERIOD'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/dividends/:id/book', pathParams: { id: 'dividend_id' } },
  mcp: {
    name: 'gnubok_book_dividend',
    title: 'Book Dividend',
    description: 'Stage the booking of a decided dividend: D 2098 or 2091 / K 2898 on the decision day; freezes the split per holder. Refused above fritt eget kapital (ABL 17:3).',
    visibility: 'search',
    keywords: ['bokför utdelning', 'utdelning 2898', 'outtagen vinstutdelning', 'beslutad utdelning'],
    stage: { pendingType: 'book_dividend', title: () => stagedTitle('book_dividend')`Bokför beslutad utdelning` },
  },
  run: (ctx, input, { dryRun }) => gated(ctx, () => bookDividend(ctx, input, { dryRun })),
})

export const dividendsPay = defineOperation({
  id: 'dividends.pay',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Mark a booked dividend paid: book D 2898 / K bank, or link the payout verifikat already booked from the bank.',
    description:
      'With journal_entry_id, links a posted verifikat that debits 2898 (what the bank feed books as Utbetald utdelning) instead of booking a second one; otherwise posts the payout through the engine on paid_on (the betalningsdag when omitted). Booking is refused while unlinked verifikat already pay the dividend\'s amount on 2898, one or several adding up to it give or take less than a krona for each, unless book_new is true. With more than twelve such verifikat to choose from, a set of some of them can be missed. A verifikat belongs to one dividend only. The KU31 deadline for the year is raised. Dry-runnable.',
    useWhen: 'The dividend left the bank.',
    doNotUseFor: 'A dividend not yet booked (POST /dividends/{id}/book first).',
    pitfalls: [
      'DIVIDEND_PAYOUT_ALREADY_BOOKED: details.candidates lists the payout verifikat already in the ledger; link one with journal_entry_id. Amounts that differ from the dividend are a guess: check that they pay this one before linking, and book a new payout with book_new when they do not. When several pay it with rounded amounts, the others can still block KU31 and K10 until the amounts add up to the öre: record no recipients for those, or the dividend is counted twice.',
      'DIVIDEND_PAYOUT_ENTRY_INVALID: the linked verifikat is not posted or does not debit 2898.',
      'DIVIDEND_ENTRY_TAKEN: another dividend already names that verifikat.',
    ],
    example: { request: { dividend_id: '4d1e…', paid_on: '2026-05-15' }, response: { data: { dividend_id: '4d1e…', status: 'paid', payout_entry_id: '8c3d…', paid_on: '2026-05-15', linked: false }, meta: META } },
  },
  input: DividendPayBody.extend({ dividend_id: UUID }).strict(),
  output: z.object({
    dividend_id: z.string(),
    status: z.enum(['decided', 'booked', 'paid', 'cancelled']),
    payout_entry_id: z.string(),
    paid_on: z.string(),
    linked: z.boolean(),
  }),
  errorCodes: [...GATE_CODES, 'DIVIDEND_NOT_FOUND', 'DIVIDEND_STATUS_INVALID', 'DIVIDEND_STEP_IN_PROGRESS', 'DIVIDEND_STEP_PERIOD_LOCKED', 'DIVIDEND_NOT_BOOKED', 'DIVIDEND_PAYOUT_ENTRY_INVALID', 'DIVIDEND_PAYOUT_ALREADY_BOOKED', 'DIVIDEND_ENTRY_TAKEN', 'DIVIDEND_FOREIGN_HOLDER', 'BOLAGET_DATES_INVALID', 'CAPITAL_NO_OPEN_PERIOD'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/dividends/:id/pay', pathParams: { id: 'dividend_id' } },
  mcp: {
    name: 'gnubok_pay_dividend',
    title: 'Pay Dividend',
    description: 'Stage the payout of a booked dividend: link the payout verifikat already booked from the bank (journal_entry_id), or book D 2898 / K bank on the payment day when none is.',
    visibility: 'search',
    keywords: ['utbetald utdelning', 'betala utdelning', 'utdelning utbetalning', '2898 1930'],
    stage: {
      pendingType: 'pay_dividend',
      title: (input) => stagedTitle('pay_dividend')`Utbetald utdelning${typeof input.paid_on === 'string' ? ` ${input.paid_on}` : ''}`,
      extras: (input) => (typeof input.paid_on === 'string' ? { periodDate: input.paid_on } : {}),
    },
  },
  run: (ctx, input, { dryRun }) => gated(ctx, () => payDividend(ctx, input, { dryRun })),
})

export const dividendsCancel = defineOperation({
  id: 'dividends.cancel',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Cancel a dividend: withdraw a decided one, or undo a booked one by storno of its decision verifikat. A paid one is refused while its payout stands.',
    description:
      'A decided dividend is withdrawn. A booked one is undone the one way the law allows (BFL 5 kap. 5 §): its decision verifikat is reversed by storno through the engine, on its own date, and the storno is recorded as the dividend moves to cancelled. A paid one is refused while its payout verifikat stands (the owners repay a paid dividend under ABL 17:6, booked on its own); when the payout was recorded by mistake and its verifikat is reversed first, the cancel takes that storno and reverses the decision. A dividend recorded from the ledger ("who received") posted nothing of its own: its record is withdrawn and the verifikat stay. A cancelled dividend leaves KU31, the K10 underlag and the fritt eget kapital check. Dry-runnable: the preview names the verifikat to reverse.',
    useWhen: 'A dividend was recorded or booked by mistake, or the stämma decision fell away.',
    doNotUseFor: 'Changing the amount of a dividend: cancel it and record the decision again.',
    pitfalls: [
      'A locked or closed period refuses the storno; the verifikat date decides the period.',
      'DIVIDEND_CANCEL_CORRECTED: a verifikat was corrected by a rättelse; reverse the rättelse first.',
      'DIVIDEND_PAID_NOT_CANCELLABLE: the payout verifikat stands; a paid dividend is repaid (ABL 17:6), or the mistaken payout verifikat is reversed first.',
      'Calling again after a failure resumes: a verifikat already reversed is taken with its storno.',
    ],
    example: { request: { dividend_id: '4d1e…' }, response: { data: { dividend_id: '4d1e…', status: 'cancelled', decision_reversal_entry_id: '9f0a…', payout_reversal_entry_id: null }, meta: META } },
  },
  input: z.object({ dividend_id: UUID }).strict(),
  output: z.object({
    dividend_id: z.string(),
    status: z.enum(['decided', 'booked', 'paid', 'cancelled']),
    decision_reversal_entry_id: z.string().nullable(),
    payout_reversal_entry_id: z.string().nullable(),
  }),
  errorCodes: [...GATE_CODES, 'DIVIDEND_NOT_FOUND', 'DIVIDEND_STATUS_INVALID', 'DIVIDEND_STEP_IN_PROGRESS', 'DIVIDEND_STEP_PERIOD_LOCKED', 'DIVIDEND_VOUCHER_UNLINKED', 'DIVIDEND_NOT_BOOKED', 'DIVIDEND_PAYOUT_ALREADY_BOOKED', 'DIVIDEND_CANCEL_CORRECTED', 'DIVIDEND_PAID_NOT_CANCELLABLE', 'DIVIDEND_PAYOUT_ENTRY_INVALID'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/dividends/:id/cancel', pathParams: { id: 'dividend_id' } },
  mcp: {
    name: 'gnubok_cancel_dividend',
    title: 'Cancel Dividend',
    description: 'Stage the cancellation of a dividend: a decided one is withdrawn; a booked or paid one is reversed by storno of its decision and payout verifikat and leaves KU31 and K10.',
    visibility: 'search',
    keywords: ['avbryt utdelning', 'makulera utdelning', 'återför utdelning', 'storno utdelning', 'felaktig utdelning'],
    stage: { pendingType: 'cancel_dividend', title: () => stagedTitle('cancel_dividend')`Avbryt utdelning` },
  },
  run: (ctx, input, { dryRun }) => gated(ctx, () => cancelDividend(ctx, input, { dryRun })),
})

const LedgerRecipientIn = z
  .object({
    party_id: UUID.nullish().describe('A person or company in the aktiebok (party_id from gnubok_get_share_register).'),
    name: NAME.nullish().describe('Or a name, for a recipient not in the aktiebok.'),
    kind: PARTY_KIND.nullish(),
    org_number: ORG.nullish().describe('A company\'s organisationsnummer. A personnummer is refused: it is added in Accounted.'),
    amount: AMOUNT.describe('What this recipient received, SEK.'),
    share_count: z.number().int().min(0).nullish(),
  })
  .strict()

export const dividendsRecordFromLedger = defineOperation({
  id: 'dividends.record-from-ledger',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Record who received a dividend whose payout is already booked (on 2898, or straight from eget kapital), so KU31 and the K10 underlag count it.',
    description:
      'The "who received" step for a dividend paid before the aktiebok existed (Utdelning som redan är bokförd): links the posted payout verifikat (debit 2898, or debit 2091 or 2098 with every credit on an asset) to the dividend register with each recipient and amount. A dividend paid in several verifikat is recorded once per verifikat, and KU31 and K10 add them up per recipient; one decided in the register (gnubok_create_dividend) is never recorded here. The recipients default to the aktiebok\'s split on the payout\'s day (today\'s holders when the aktiebok has none then) and must add up to the payout; the decision day defaults to the payout\'s day and the payment day to the decision day. Nothing is booked. Personnummer are added in Accounted (Aktiebok), never here. Dry-runnable; the approval records exactly the recipients the preview showed.',
    useWhen: 'gnubok_get_ku31_status lists the payout under ledger_payouts (blocker KU31_LEDGER_PAYOUT), or under equity_payouts (warning KU31_EQUITY_PAYOUT) and it was a dividend.',
    doNotUseFor: 'A dividend recorded in the register and not yet paid (gnubok_pay_dividend links its payout), or a new dividend decision (gnubok_create_dividend).',
    pitfalls: [
      'payout_entry_id is journal_entry_id from ledger_payouts or equity_payouts in gnubok_get_ku31_status for the payout\'s year.',
      'DIVIDEND_RECIPIENTS_MISMATCH: the amounts must add up to the payout to the öre.',
      'BOLAGET_DATES_INVALID: paid_on is in a later year than the payout verifikat (the dividend could be disposed of when it was paid out at the latest), or decided_on is after paid_on.',
      'VALIDATION_ERROR: a recipient is listed twice (the same party, a name the aktiebok already means, or the same organisationsnummer).',
      'DIVIDEND_ENTRY_TAKEN with details.register_dividend_unpaid: the payout pays a dividend in the register (its amount, alone or with other payouts after its decision, as a transfer to each holder) and KU31 reports it from there; one not yet marked paid links it with gnubok_pay_dividend (journal_entry_id).',
      'A recipient without a personnummer still blocks KU31 (KU31_PERSONNUMMER_MISSING): it is added in Accounted.',
      'A record made by mistake is withdrawn with gnubok_cancel_dividend; the verifikat stay.',
      'A payout from ledger_payouts can pay a dividend decided in the register, such as one whose other transfers left after the end of the year: when the preview warns so, ask before approving, or KU31 and K10 count it twice. When it does, link the verifikat the warning names, if any, to that dividend with gnubok_pay_dividend (journal_entry_id).',
      'A payout from equity_payouts is never matched to a dividend already in the register: when the preview warns that the register has dividends paid that year, check that this verifikat is not the same money booked again (after a rättelse, say) before approving, or KU31 counts it twice.',
    ],
    example: {
      request: { payout_entry_id: '8c3d…', decided_by: 'extra_stamma' },
      response: { data: { dividend_id: '4d1e…', status: 'paid', total_amount: 50000, record_date: '2026-04-30', payment_date: '2026-04-30', distributions: [{ party_id: '9c1e…', share_count: 1000, amount: 50000 }] }, meta: META },
    },
  },
  input: z
    .object({
      payout_entry_id: UUID.describe('The payout verifikat, on 2898 or straight from eget kapital: journal_entry_id from ledger_payouts or equity_payouts in gnubok_get_ku31_status.'),
      decided_by: z.enum(DIVIDEND_DECIDED_BY).describe('arsstamma or extra_stamma: the stämma that decided the dividend (ABL 18:1).'),
      decided_on: saneIsoDateSchema.nullish().describe('The decision day; the payout\'s day when omitted.'),
      paid_on: saneIsoDateSchema
        .nullish()
        .describe('The day the dividend could be disposed of, which decides the KU31 inkomstår: the stämma day unless the stämma decided a later betalningsdag, so a dividend decided in December and paid out in January belongs to December\'s year. Not before decided_on, not in a later year than the payout verifikat. decided_on when omitted, or the payout\'s day when decided_on is omitted too.'),
      recipients: z
        .array(LedgerRecipientIn)
        .min(1)
        .max(200)
        .nullish()
        .describe('Who received how much, adding up to the payout; the aktiebok\'s split when omitted.'),
      note: NOTE.nullish(),
    })
    .strict(),
  output: DividendCreatedOut,
  errorCodes: [
    ...GATE_CODES,
    'DIVIDEND_PAYOUT_ENTRY_INVALID',
    'DIVIDEND_ENTRY_TAKEN',
    'DIVIDEND_RECIPIENTS_MISMATCH',
    'DIVIDEND_NO_HOLDERS',
    'BOLAGET_DATES_INVALID',
    'BOLAGET_PARTY_NOT_FOUND',
    'BOLAGET_PARTY_INVALID',
    'BOLAGET_PERSONNUMMER_IN_APP_ONLY',
    'VALIDATION_ERROR',
  ],
  mcp: {
    name: 'gnubok_record_ledger_dividend',
    title: 'Record Dividend Already Booked',
    description:
      'Stage recording who received a dividend already booked, on 2898 or straight from 2091 or 2098 (ledger_payouts or equity_payouts in gnubok_get_ku31_status), so KU31 and K10 count it. Recipients default to the aktiebok split. Books nothing; personnummer are added in Accounted.',
    visibility: 'search',
    keywords: ['utdelning som redan är bokförd', 'bokförd utdelning', 'extrautdelning', 'utdelning 2898', 'utdelning 2091', 'mottagare utdelning', 'ku31 utbetalning', 'koppla utdelning'],
    stage: {
      pendingType: 'record_ledger_dividend',
      title: (_input, preview) =>
        typeof preview?.voucher === 'string' && preview.voucher !== '-'
          ? stagedTitle('record_ledger_dividend_voucher')`Utdelning som redan är bokförd, ${preview.voucher}`
          : stagedTitle('record_ledger_dividend')`Utdelning som redan är bokförd`,
      // The approval records the days and the recipients the card showed,
      // not a split the aktiebok gives later.
      pinParams: (input, preview) => ({
        ...input,
        decided_on: preview.decided_on,
        paid_on: preview.paid_on,
        recipients: preview.recipients,
      }),
      // The card names the payout's voucher and each recipient with the amount.
      preview: (_input, preview) => ({
        voucher: preview.voucher,
        decided_on: preview.decided_on,
        paid_on: preview.paid_on,
        total_amount: preview.total_amount,
        recipients: ((preview.recipients as Array<{ name: string | null; amount: number }> | undefined) ?? []).map(
          (r) => `${r.name ?? '-'}: ${formatCurrency(r.amount)}`,
        ),
        // A payout may pay a dividend already in the register, or, straight
        // from eget kapital, be the same money as one of the year booked twice.
        ...(Array.isArray(preview.warnings) && preview.warnings.length > 0 ? { warnings: preview.warnings } : {}),
      }),
      extras: () => ({
        next: {
          description: 'After approval, read gnubok_get_ku31_status for the year: the payout is no longer listed under ledger_payouts or equity_payouts. A recipient without a personnummer is completed in Accounted.',
          tool: 'gnubok_get_ku31_status',
        },
      }),
    },
  },
  run: (ctx, input, { dryRun }) => gated(ctx, () => recordLedgerPayout(ctx, input, { dryRun })),
})

export const shareholderContributionsCreate = defineOperation({
  id: 'shareholder-contributions.create',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Register and book an aktieägartillskott (villkorat or ovillkorat), or the repayment of a villkorat one; or register one that is in the ledger already.',
    description:
      'A tillskott is booked to balanserat resultat when promised (K2 15.5): D bank (or 1685 while only promised) / K 2093 Erhållna aktieägartillskott. A repayment of a villkorat tillskott (K2 15.6) is a value transfer: it books D 2093 / K bank only on a stämma decision (decided_by, decided_on) and within the fritt eget kapital on the decision day (ABL 17:3). With already_booked nothing is posted: a tillskott or repayment that is in the ledger already, such as in the ingående balans after an SIE import, enters the register, so that a later repayment can point at it. Name the shareholder by party_id or by name. Dry-runnable.',
    useWhen: 'A shareholder put money into the company without shares or a loan, a villkorat tillskott is repaid, or the ledger holds a tillskott on 2093 that the register does not.',
    doNotUseFor: 'A loan from the owner (a liability on 2393/2893) or a nyemission (POST /capital-changes).',
    pitfalls: [
      'CONTRIBUTION_NOT_CONDITIONAL: only a villkorat tillskott is repaid.',
      'CONTRIBUTION_REPAYMENT_EXCEEDS: more than what is left of the tillskott.',
      'CONTRIBUTION_REPAYMENT_DECISION_MISSING: a repayment needs the stämma (decided_by arsstamma or extra_stamma) and its decided_on.',
      'CONTRIBUTION_REPAYMENT_EXCEEDS_FREE_EQUITY: the fritt eget kapital on the decision day does not cover it.',
      'CONTRIBUTION_ALREADY_BOOKED: the same shareholder, day and amount is booked already, most often by this request when its answer was lost. Only for another payment: send the ids a dry run gives in same_booked_contribution_ids as besides_contribution_ids, with a new Idempotency-Key.',
      'CAPITAL_STEP_IN_PROGRESS: an earlier try may still be under way. Wait 15 minutes; one that posted nothing is then taken back by the next try, sent with a new Idempotency-Key.',
      'A tillskott in an imported ingående balans or an earlier verifikat needs already_booked: true; without it the amount is booked a second time.',
      'already_booked: enter each tillskott with its original amount and day, then each repayment made since, with its stämma decision. A repayment entered so is not checked against the fritt eget kapital, but it lowers what is left for the next one. One entered wrong is removed in Accounted (Bolaget, Kapital).',
      'CONTRIBUTION_ABOVE_LEDGER (warning): the register holds more than the balance on 2093. Check the amount, and whether an earlier repayment is missing; enter that one first.',
      'CAPITAL_VOUCHER_UNLINKED: a posted verifikat that no contribution names looks like this one. Check it and enter this one with already_booked: true, with a new Idempotency-Key.',
    ],
    example: { request: { party_id: '9c1e…', promised_on: '2026-03-01', amount: 50000, conditional: true }, response: { data: { shareholder_contribution_id: '2f4a…', kind: 'contribution', party_id: '9c1e…', amount: 50000, journal_entry_id: '7a2b…' }, meta: META } },
  },
  input: z
    .object({
      kind: z.enum(CONTRIBUTION_KINDS).nullish().describe('contribution (default) or repayment.'),
      party_id: UUID.nullish().describe('The shareholder (from gnubok_get_share_register).'),
      holder_name: NAME.nullish().describe('Or the shareholder\'s name, when new.'),
      holder_kind: PARTY_KIND.nullish(),
      holder_org_number: ORG.nullish().describe('A company shareholder\'s org number. Never a personnummer.'),
      promised_on: saneIsoDateSchema.describe('Contribution: the day it was promised (utfästelse). Repayment: the payment day.'),
      amount: AMOUNT,
      conditional: z.boolean().nullish().describe('Villkorat: may be repaid out of distributable equity.'),
      repays_contribution_id: UUID.nullish().describe('Repayment: the villkorat tillskott repaid.'),
      decided_on: saneIsoDateSchema.nullish().describe('Repayment: the day the stämma decided it (required); the fritt eget kapital is checked on it.'),
      decided_by: z.enum(CAPITAL_DECIDED_BY).nullish().describe('Repayment: arsstamma or extra_stamma (required).'),
      decision_id: UUID.nullish(),
      document_id: UUID.nullish().describe('The tillskott agreement in the archive.'),
      already_booked: z.boolean().nullish().describe('True when the tillskott or repayment is in the ledger already (an imported ingående balans, an earlier verifikat): it enters the register and nothing is posted. counter_account is then not used.'),
      counter_account: ContributionCounterAccount.nullish(),
      besides_contribution_ids: z.array(UUID).nullish().describe('Only when the same shareholder, day and amount is booked already and this is another payment: the ids of those (same_booked_contribution_ids in the dry run).'),
      note: NOTE.nullish(),
    })
    .strict(),
  output: z.object({
    shareholder_contribution_id: z.string(),
    kind: z.enum(CONTRIBUTION_KINDS),
    party_id: z.string(),
    amount: z.number(),
    journal_entry_id: z.string().nullable().describe('Null with already_booked: nothing was posted.'),
  }),
  errorCodes: [...GATE_CODES, 'CONTRIBUTION_NOT_FOUND', 'CONTRIBUTION_NOT_CONDITIONAL', 'CONTRIBUTION_REPAYMENT_EXCEEDS', 'CONTRIBUTION_REPAYMENT_DECISION_MISSING', 'CONTRIBUTION_REPAYMENT_EXCEEDS_FREE_EQUITY', 'CONTRIBUTION_ALREADY_BOOKED', 'CAPITAL_STEP_IN_PROGRESS', 'CAPITAL_STEP_PERIOD_LOCKED', 'CAPITAL_VOUCHER_UNLINKED', 'CAPITAL_EQUITY_UNCHECKED', 'BOLAGET_DATES_INVALID', 'BOLAGET_PARTY_NOT_FOUND', 'BOLAGET_PARTY_INVALID', 'BOLAGET_PERSONNUMMER_IN_APP_ONLY', 'CAPITAL_NO_OPEN_PERIOD'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/shareholder-contributions' },
  mcp: {
    name: 'gnubok_create_shareholder_contribution',
    title: 'Create Shareholder Contribution',
    description: 'Stage an aktieägartillskott (villkorat or ovillkorat): booked D bank / K 2093 (K2 15.5); or the repayment of a villkorat one, D 2093 / K bank, on a stämma decision within fritt eget kapital. One in the ledger already (SIE import, opening balance): already_booked, nothing posted.',
    visibility: 'search',
    keywords: ['aktieägartillskott', 'villkorat aktieägartillskott', 'ovillkorat aktieägartillskott', 'kapitaltillskott', 'återbetalning tillskott'],
    stage: { pendingType: 'create_shareholder_contribution', title: (input) =>
        input.already_booked
          ? input.kind === 'repayment'
            ? stagedTitle('create_shareholder_contribution_repayment_already_booked')`Återbetalning av aktieägartillskott som redan är bokförd`
            : stagedTitle('create_shareholder_contribution_already_booked')`Aktieägartillskott som redan är bokfört`
          : input.kind === 'repayment'
            ? stagedTitle('create_shareholder_contribution_repayment')`Återbetalning av aktieägartillskott`
            : stagedTitle('create_shareholder_contribution')`Aktieägartillskott`,
      // The approver saw which ones are booked already: the approval books this one besides those, and no other.
      pinParams: (input, preview) => ({ ...input, besides_contribution_ids: preview.same_booked_contribution_ids ?? null }),
    },
  },
  run: (ctx, input, { dryRun }) =>
    gated(ctx, () =>
      createShareholderContribution(
        ctx,
        {
          ...input,
          holder: { party_id: input.party_id ?? null, name: input.holder_name ?? null, kind: input.holder_kind ?? null, org_number: input.holder_org_number ?? null },
        },
        { dryRun },
      ),
    ),
})

export const capitalChangesCreate = defineOperation({
  id: 'capital-changes.create',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Record a nyemission, fondemission or minskning av aktiekapitalet, with its allotment and its filing deadlines.',
    description:
      'Records the decision and the change of aktiekapital (kvotvärde x shares when omitted). A nyemission\'s överkurs goes to the fri överkursfond unless premium_bound_amount puts part of it in the bunden (ABL 13:4). A nyemission\'s allotment goes into the aktiebok genast (ABL 13:18). Raises the deadlines: nyemission 6 months (13:27), fondemission genast (12:10), minskning 4 months (20:19) and the notice to the holders (20:18). Nothing is booked: POST /capital-changes/{id}/book. Dry-runnable.',
    useWhen: 'The stämma (or the board under an authorisation) decided to change the aktiekapital.',
    doNotUseFor: 'A share transfer (POST /share-register/events) or a dividend (POST /dividends).',
    pitfalls: [
      'The allotment must add up to share_count.',
      'Fondemission and minskning shares are entered in the aktiebok after registration.',
      'CAPITAL_BOARD_APPROVAL_MISSING: a nyemission the board decided enters the aktiebok only with stamma_approved_on (ABL 13:32); record it without allotments until then.',
      'CAPITAL_REPAYMENT_NOT_REPORTED (warning): a minskning för återbetalning is reported to Skatteverket, on KU31 without indragning of shares (utdelning) or on KU32 with it (inlösen); Accounted makes neither, nor the K10 lines, yet.',
    ],
    example: { request: { kind: 'nyemission', decided_on: '2026-09-01', decided_by: 'extra_stamma', share_count: 100, price_per_share: 1000, allotments: [{ party_id: '9c1e…', share_count: 100 }] }, response: { data: { capital_change_id: '5e6f…', kind: 'nyemission', share_capital_amount: 2500, premium_amount: 97500, share_register_event_ids: ['7a2b…'] }, meta: META } },
  },
  input: z
    .object({
      kind: z.enum(CAPITAL_CHANGE_KINDS),
      decided_on: saneIsoDateSchema,
      decided_by: z.enum(CAPITAL_DECIDED_BY),
      decision_id: UUID.nullish(),
      document_id: UUID.nullish(),
      share_class_id: UUID.nullish().describe('The class; optional with one class.'),
      share_count: z.number().int().min(0).max(1_000_000_000).describe('New shares (emission) or cancelled shares (minskning); 0 when only the kvotvärde changes.'),
      share_capital_amount: AMOUNT.nullish().describe('The change of aktiekapital; kvotvärde x share_count when omitted.'),
      price_per_share: z.number().positive().max(1e9).nullish().describe('Nyemission: the subscription price per share.'),
      premium_bound_amount: z.number().min(0).max(1e12).nullish().describe('Nyemission: of the överkurs, the part the decision puts in the bunden överkursfond (2087, ABL 13:4); 0 (all to the fri, 2097) when omitted.'),
      subscription_start: saneIsoDateSchema.nullish(),
      subscription_end: saneIsoDateSchema.nullish(),
      source_account: z.enum(FONDEMISSION_SOURCE_ACCOUNTS).nullish().describe('Fondemission: the fund (ABL 12:1); 2091 when omitted.'),
      purpose: z.enum(MINSKNING_PURPOSES).nullish().describe('Minskning: forlusttackning, aterbetalning or fri_fond (ABL 20:1).'),
      allotments: z
        .array(
          z
            .object({
              party_id: UUID.nullish(),
              name: NAME.nullish(),
              kind: PARTY_KIND.nullish(),
              org_number: ORG.nullish(),
              share_count: z.number().int().min(1),
            })
            .strict(),
        )
        .max(200)
        .nullish()
        .describe('Nyemission: who was allotted how many shares.'),
      allotted_on: saneIsoDateSchema.nullish().describe('The allotment day; the decision day (or stamma_approved_on when later) when omitted.'),
      stamma_approved_on: saneIsoDateSchema
        .nullish()
        .describe('decided_by styrelse: the day the bolagsstämma approved (ABL 13:31) or authorised (13:35) the nyemission. Required for the allotment to enter the aktiebok (13:32).'),
      note: NOTE.nullish(),
    })
    .strict(),
  output: z.object({
    capital_change_id: z.string(),
    kind: z.enum(CAPITAL_CHANGE_KINDS),
    share_capital_amount: z.number(),
    premium_amount: z.number(),
    premium_bound_amount: z.number(),
    share_register_event_ids: z.array(z.string()),
  }),
  errorCodes: [...GATE_CODES, 'VALIDATION_ERROR', 'BOLAGET_DATES_INVALID', 'CAPITAL_BOARD_APPROVAL_MISSING', 'SHARE_REGISTER_RANGE_TAKEN', 'SHARE_CLASS_REQUIRED', 'BOLAGET_PARTY_INVALID'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/capital-changes' },
  mcp: {
    name: 'gnubok_create_capital_change',
    title: 'Create Capital Change',
    description: 'Stage a nyemission (allotment into the aktiebok), fondemission or minskning av aktiekapitalet, with its Bolagsverket deadlines. Book payment and registration with gnubok_book_capital_change.',
    visibility: 'search',
    keywords: ['nyemission', 'fondemission', 'minskning av aktiekapitalet', 'emission', 'teckning', 'aktiekapital'],
    stage: { pendingType: 'create_capital_change', title: (input) => mapTitleText(stagedTitle('create_capital_change')`Kapitaländring: ${typeof input.kind === 'string' ? input.kind : ''}`, (text) => text.trim()) },
  },
  run: (ctx, input, { dryRun }) => gated(ctx, () => createCapitalChange(ctx, input, { dryRun })),
})

export const capitalChangesBook = defineOperation({
  id: 'capital-changes.book',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Book a capital change: a nyemission\'s payment (D bank / K 2082, 2087, 2097), or the registration of any change.',
    description:
      'step payment (nyemission only): D bank / K 2082 Ej registrerat aktiekapital, 2087 Bunden överkursfond (the part the decision put there) and 2097 Fri överkursfond. step registration on the Bolagsverket registration day: nyemission D 2082 / K 2081 (13:29; payment must be booked first, 13:28), fondemission D the fund / K 2081 (12:10), minskning D 2081 / K 2091 or 2890 (20:20). Dry-runnable.',
    useWhen: 'The subscription money came in, or Bolagsverket registered the change.',
    doNotUseFor: 'Recording the decision (POST /capital-changes).',
    pitfalls: ['CAPITAL_CHANGE_NOT_PAID: book the payment before the registration.', 'CAPITAL_STEP_IN_PROGRESS: an earlier try may still be under way. Wait 15 minutes; one that posted nothing is then taken back by the next try, sent with a new Idempotency-Key.', 'CAPITAL_VOUCHER_UNLINKED: a posted verifikat that no change names looks like this step. Check it and reverse it before booking again, with a new Idempotency-Key.', 'CAPITAL_REPAYMENT_NOT_REPORTED (warning) on the registration of a minskning för återbetalning: KU31 or KU32 and the K10 lines for it are not made by Accounted yet.'],
    example: { request: { capital_change_id: '5e6f…', step: 'registration', date: '2026-10-01' }, response: { data: { capital_change_id: '5e6f…', step: 'registration', journal_entry_id: '7a2b…', status: 'registered' }, meta: META } },
  },
  input: CapitalChangeBookBody.extend({ capital_change_id: UUID }).strict(),
  output: z.object({
    capital_change_id: z.string(),
    step: z.enum(['payment', 'registration']),
    journal_entry_id: z.string(),
    status: z.enum(['decided', 'registered', 'cancelled']),
  }),
  errorCodes: [...GATE_CODES, 'CAPITAL_CHANGE_NOT_FOUND', 'CAPITAL_CHANGE_STATUS_INVALID', 'CAPITAL_CHANGE_NOT_PAID', 'CAPITAL_STEP_IN_PROGRESS', 'CAPITAL_STEP_PERIOD_LOCKED', 'CAPITAL_VOUCHER_UNLINKED', 'BOLAGET_DATES_INVALID', 'CAPITAL_NO_OPEN_PERIOD'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/capital-changes/:id/book', pathParams: { id: 'capital_change_id' } },
  mcp: {
    name: 'gnubok_book_capital_change',
    title: 'Book Capital Change',
    description: 'Stage the booking of a capital change: a nyemission payment (D bank / K 2082, 2087, 2097) or a registration (2082 to 2081, fund to 2081, or 2081 out).',
    visibility: 'search',
    keywords: ['bokför nyemission', 'registrerad nyemission', 'ej registrerat aktiekapital', 'fondemission bokföring', 'minskning bokföring'],
    stage: {
      pendingType: 'book_capital_change',
      title: (input) => (input.step === 'payment' ? stagedTitle('book_capital_change_payment')`Inbetalning av nyemission` : stagedTitle('book_capital_change')`Registrerad kapitaländring`),
      extras: (input) => (typeof input.date === 'string' ? { periodDate: input.date } : {}),
    },
  },
  run: (ctx, input, { dryRun }) => gated(ctx, () => bookCapitalChange(ctx, input, { dryRun })),
})

export const BOLAGET_CAPITAL_OPERATIONS = [
  capitalEventsGet,
  ku31StatusGet,
  dividendsCreate,
  dividendsBook,
  dividendsPay,
  dividendsCancel,
  dividendsRecordFromLedger,
  shareholderContributionsCreate,
  capitalChangesCreate,
  capitalChangesBook,
] as const
