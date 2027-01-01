/**
 * What the MCP tools answer for a supplier's credit note in the inbox that
 * was handed to the wrong one (issue #2980): nothing is staged, because a
 * credit note is never a payable, and a verifikat by hand leaves it out of
 * the leverantörsreskontra. The answer says which invoice it credits and
 * hands over to gnubok_credit_supplier_invoice: with that invoice when the
 * credit note is for all of it, with the inbox item alone when it is for no
 * whole invoice and the company can register it on its own, as the app
 * offers it (InboxCreditNotePanel). An invoice that only shares its amount,
 * an amount that does not fit, or several invoices it could be for, is handed
 * back to the agent (and the user) to decide, never guessed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveInboxKind, type InboxKindSource } from '@/lib/documents/inbox-kind'
import { canRegisterOwnCredit } from '@/lib/invoices/supplier-credit-setoff/book'
import { startPackageForTool } from '@/lib/modules/package-doors'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import type { OperationContext } from '@/lib/operations/types'
import { creditSupplierInvoice } from '@/lib/supplier-invoices/credit'
import { supplierCreditNoteNumber } from '@/lib/supplier-invoices/credit-note'
import { mayStandOnItsOwn } from '@/lib/supplier-invoices/credit-reading'
import {
  compareCreditToInvoice,
  creditNoteFromReading,
  resolveInboxCreditTarget,
  type CreditTargetCandidate,
  type CreditTargetResolution,
  type InboxCreditNoteSource,
} from '@/lib/supplier-invoices/credit-target'
import { payableNetCredit } from '@/lib/supplier-invoices/register-booked'
import { findRegisteredCredits, type RegisteredCredit } from '@/lib/supplier-invoices/registered-credits'
import { formatCurrency } from '@/lib/utils'

/** What closes a credit registered on its own: the set-off a person makes on its page. */
export const CREDIT_SET_OFF_IN_APP =
  "the user sets it off against the supplier's open invoices in Accounted (Kvitta mot fakturor on the credit's page, /supplier-invoices/<supplier_invoice_id>)"

export interface CreditNoteHandoff {
  message: string
  preview: Record<string, unknown>
  next?: { description: string; tool?: string; args?: Record<string, unknown> }
}

export interface InboxCreditNote {
  /** The invoice it credits. */
  target: CreditTargetResolution
  /** Whether the company registers it on its own instead. */
  registersOwn: boolean
  /** The number it is registered under: its own, else the one Kreditera gives a credit of the invoice it names. */
  number: string | null
  /** The supplier's credits of the same amount that are registered already: it may be one of them. */
  sameAmount: RegisteredCredit[]
}

export async function readInboxCreditNote(
  supabase: SupabaseClient,
  companyId: string,
  item: InboxCreditNoteSource,
  hints: { supplierId?: string | null } = {},
): Promise<InboxCreditNote> {
  const target = await resolveInboxCreditTarget(supabase, companyId, item, hints)
  const reading = creditNoteFromReading(item.extracted_data)
  // An invoice that only shares its amount is no invoice to number it by.
  const credited = target.matched_on === 'invoice_number' ? target.invoice?.supplier_invoice_number : null
  const number = supplierCreditNoteNumber(credited ?? reading.referencedNumber, reading.creditNoteNumber)
  const registering = startPackageForTool('gnubok_create_supplier_invoice_from_inbox')
  const registersOwn =
    mayStandOnItsOwn(target)
    && (await canRegisterOwnCredit(supabase, companyId, item.extracted_data ?? null))
    && !(registering && (await packageStartRefusal(supabase, companyId, registering)))
  const supplierId = hints.supplierId ?? item.matched_supplier_id ?? target.candidates[0]?.supplier_id
  const sameAmount = mayStandOnItsOwn(target) && supplierId
    ? (await findRegisteredCredits(supabase, companyId, { supplierId, number, total: reading.total, currency: reading.currency })).sameAmount
    : []
  return { target, registersOwn, number, sameAmount }
}

export function creditNoteHandoff(
  inboxItemId: string,
  { target, registersOwn, sameAmount }: Pick<InboxCreditNote, 'target' | 'registersOwn'> & Partial<InboxCreditNote>,
  /** The date to credit a whole invoice on, when the credit note has none of its own that takes it. */
  creditDate?: string,
): CreditNoteHandoff {
  const preview = { document_kind: 'credit_note', credit_target: target }
  const invoice = target.invoice
  const label = invoice
    ? `${invoice.supplier_name ?? 'the supplier'}'s invoice ${invoice.supplier_invoice_number ?? invoice.supplier_invoice_id} (${invoice.total} ${invoice.currency})`
    : ''
  const lead = 'This inbox item is a credit note, not a supplier invoice: nothing was staged.'
  const registeredCredit = sameAmount?.[0]
  const onItsOwn =
    (registeredCredit
      ? `The supplier already has a registered credit of this amount (${registeredCredit.supplier_invoice_number ?? registeredCredit.id}, ${registeredCredit.invoice_date}): ask the user whether this is the same one before you register it. `
      : '')
    + `gnubok_credit_supplier_invoice with inbox_item_id alone registers it on its own, below zero; then ${CREDIT_SET_OFF_IN_APP}.`
  const byHand =
    'Under kontantmetoden or in a foreign currency a credit note for no whole invoice is booked as its own verifikat (gnubok_create_voucher with this inbox_item_id).'
  const registerOwn = {
    description: 'Stage the credit note as a credit of its own.',
    tool: 'gnubok_credit_supplier_invoice',
    args: { inbox_item_id: inboxItemId },
  }
  // No args: with the inbox item alone the call would register it on its own.
  const creditPicked = {
    description: 'After the user picks the invoice, stage its credit with that supplier_invoice_id and this inbox_item_id.',
    tool: 'gnubok_credit_supplier_invoice',
  }

  switch (target.status) {
    case 'matched': {
      const creditIt = {
        tool: 'gnubok_credit_supplier_invoice',
        args: { supplier_invoice_id: invoice!.supplier_invoice_id, inbox_item_id: inboxItemId, ...(creditDate ? { credit_date: creditDate } : {}) },
      }
      if (target.matched_on === 'supplier_amount') {
        return {
          message: `${lead} It names no invoice. ${label} has the same amount: ask the user whether it credits that one. When it does not: ${registersOwn ? onItsOwn : byHand}`,
          preview,
          next: { description: `When the user says it credits ${label}, stage that credit from this credit note.`, ...creditIt },
        }
      }
      return {
        message:
          `${lead} It credits ${label}. Credit that invoice with the inbox item`
          + (creditDate
            ? ` and credit_date ${creditDate} (the credit note's own date is missing or cannot take the credit): its number and document are used.`
            : ": the credit note's date, number and document are used."),
        preview,
        next: { description: `Stage the credit of ${label} from this credit note.`, ...creditIt },
      }
    }
    case 'partial': {
      const part = `${lead} It credits only part of ${label} (${target.credit_total} of ${invoice!.total}), and the credit of an invoice always takes all of it: never pass that supplier_invoice_id.`
      return registersOwn
        ? { message: `${part} ${onItsOwn}`, preview, next: registerOwn }
        : { message: `${part} ${byHand}`, preview }
    }
    case 'amount_differs':
      return {
        message:
          `${lead} It references ${label}, but its amount was not read, exceeds the invoice or is in another currency. Check the amount on the underlag and correct it with gnubok_set_inbox_extracted_data, then call gnubok_credit_supplier_invoice with this inbox_item_id. `
          + (registersOwn ? 'An amount that is right as read is registered on its own, below zero, by that same call.' : `When the amount is right as read: ${byHand}`),
        preview,
        next: {
          description: 'Correct totals on the inbox item from the underlag, then retry.',
          tool: 'gnubok_set_inbox_extracted_data',
          args: { inbox_item_id: inboxItemId },
        },
      }
    case 'already_credited':
      return {
        message: `${lead} The invoice it references, ${label}, is already credited. Tell the user; do not credit again.`,
        preview,
      }
    case 'ambiguous':
      return {
        message:
          `${lead} ${target.candidates.length} invoices fit it (preview.credit_target.candidates). Ask the user which one it credits, then call gnubok_credit_supplier_invoice with that supplier_invoice_id and this inbox_item_id.`
          + (registersOwn ? ` When it credits none of them whole: ${onItsOwn}` : ''),
        preview,
        next: creditPicked,
      }
    default: {
      const open = target.candidates.length > 0
      const none = open
        ? `${lead} No registered invoice has the number it references, or its amount when it references none.`
        : `${lead} No registered invoice from this supplier matches it.`
      if (registersOwn) {
        return {
          message: open
            ? `${none} When the document or the user says it credits one of preview.credit_target.candidates whole, pass that supplier_invoice_id with this inbox_item_id. Otherwise (a part, several invoices, returned goods): ${onItsOwn}`
            : `${none} ${onItsOwn}`,
          preview,
          next: registerOwn,
        }
      }
      return open
        ? {
            message: `${none} preview.credit_target.candidates lists the supplier's invoices that can still be credited: ask the user which one it credits. ${byHand}`,
            preview,
            next: creditPicked,
          }
        : { message: `${none} Find the original with gnubok_list_supplier_invoices, or ask the user. ${byHand}`, preview }
    }
  }
}

type CreditOutcome = Awaited<ReturnType<typeof creditSupplierInvoice>>

/** Kreditera can never credit this invoice: its rows do not add up to it, or it is in a foreign currency without a rate. */
function isNeverCredited(outcome: CreditOutcome): boolean {
  if (outcome.ok) return false
  const code = (outcome.error as { code?: unknown } | undefined)?.code ?? outcome.code
  return code === 'SI_CREDIT_ROWS_MISMATCH' || code === 'SI_FX_RATE_MISSING'
}

/** The credit note's own date cannot take the credit: it is locked, or before the invoice. */
function isDateRefused(outcome: CreditOutcome): boolean {
  if (outcome.ok) return false
  return outcome.code === 'SI_CREDIT_PERIOD_LOCKED' || (outcome.code === 'VALIDATION_ERROR' && outcome.details?.field === 'credit_date')
}

interface VoucherAnswer {
  handoff: CreditNoteHandoff | null
  notes: string[]
}

const BY_HAND_LEAVES_IT_OUT =
  'A verifikat by hand leaves the credit out of the leverantörsreskontra. Without the suppliers:write scope, ask the user to credit it from the inbox in Accounted.'

/** The same answer to a caller that may not read supplier invoices: what the document is and where it goes, and nothing of the invoices. */
function namingNoInvoice(inboxItemId: string, { handoff, notes }: VoucherAnswer): VoucherAnswer {
  return {
    handoff: handoff && {
      message: `This inbox item is a credit note, not a supplier invoice: nothing was staged. gnubok_credit_supplier_invoice with this inbox_item_id takes it. ${BY_HAND_LEAVES_IT_OUT}`,
      preview: { document_kind: 'credit_note' },
      next: {
        description: 'Credit it in the leverantörsreskontra from the inbox item.',
        tool: 'gnubok_credit_supplier_invoice',
        args: { inbox_item_id: inboxItemId },
      },
    },
    notes: notes.length > 0
      ? ['Underlaget är en kreditfaktura. Kontrollera bland leverantörens fakturor vilken den gäller, och att den inte är registrerad redan.']
      : [],
  }
}

/**
 * The same answer to a verifikat by hand that takes the credit note off
 * leverantörsskulder: the books would then hold the credit and the
 * leverantörsreskontra would not. Also when Kreditera refuses the invoice now
 * (a payment on its way): that refusal is the answer, and a verifikat would go
 * around it. No handoff, and the verifikat is staged, when it moves no skuld
 * (a refund booked on the bank row) and when no tool registers the credit:
 * kontantmetoden, a foreign currency, the supplier invoice package switched
 * off, a credit note with no number and no invoice to number it by, an invoice
 * Kreditera can never credit. `notes` then say on its card what the credit
 * note may be for (ownCreditNotes). A caller that may not read supplier
 * invoices gets the same decision with none of them named.
 */
export async function creditNoteVoucherHandoff(
  ctx: OperationContext,
  item: InboxKindSource & InboxCreditNoteSource & { id: string },
  lines: Parameters<typeof payableNetCredit>[0],
  entryDate: string,
  mayNameInvoices: boolean,
): Promise<VoucherAnswer> {
  const answer = await answerCreditNoteVoucher(ctx, item, lines, entryDate)
  return mayNameInvoices ? answer : namingNoInvoice(item.id, answer)
}

async function answerCreditNoteVoucher(
  ctx: OperationContext,
  item: InboxKindSource & InboxCreditNoteSource & { id: string },
  lines: Parameters<typeof payableNetCredit>[0],
  entryDate: string,
): Promise<VoucherAnswer> {
  if (resolveInboxKind(item) !== 'credit_note' || payableNetCredit(lines) >= 0) return { handoff: null, notes: [] }
  const read = await readInboxCreditNote(ctx.supabase, ctx.companyId, item)
  const reading = creditNoteFromReading(item.extracted_data)
  const { target } = read
  // The verifikat's date, when the credit note has none of its own that takes the credit.
  let creditDate: string | undefined
  if (mayStandOnItsOwn(target)) {
    if (!read.registersOwn || !read.number) return { handoff: null, notes: ownCreditNotes(read, reading, entryDate) }
  } else if (target.status === 'matched') {
    const credited = (dated: { credit_date?: string }) =>
      creditSupplierInvoice(ctx, target.invoice!.supplier_invoice_id, { inbox_item_id: item.id, ...dated }, { dryRun: true })
    let credit = reading.creditNoteDate ? await credited({}) : null
    if (!credit || isDateRefused(credit)) {
      creditDate = entryDate
      credit = await credited({ credit_date: entryDate })
    }
    if (isNeverCredited(credit)) return { handoff: null, notes: [] }
  }
  const handoff = creditNoteHandoff(item.id, read, creditDate)
  if (target.status === 'already_credited') return { handoff, notes: [] }
  return {
    handoff: {
      ...handoff,
      message: `${handoff.message} ${BY_HAND_LEAVES_IT_OUT}`,
    },
    notes: [],
  }
}

/**
 * What the approver of Kreditera is told when the supplier has a credit of the
 * same amount registered on its own: it may be this credit note, and both
 * would take the purchase off twice. Null when there is none, or when it is
 * the one being credited (`credited_invoice_id`), which takes it back.
 */
export async function registeredOnItsOwnNote(
  supabase: SupabaseClient,
  companyId: string,
  credit: { supplier_id: string; total: number; currency: string; credited_invoice_id: string },
): Promise<string | null> {
  const { sameAmount } = await findRegisteredCredits(supabase, companyId, { supplierId: credit.supplier_id, number: null, total: credit.total, currency: credit.currency })
  const own = sameAmount.find((row) => !row.is_credit_note && row.id !== credit.credited_invoice_id)
  if (!own) return null
  return `Leverantören har redan en kreditfaktura på samma belopp, registrerad för sig: ${own.supplier_invoice_number ?? 'utan nummer'}, ${own.invoice_date}. Är det samma kreditfaktura ska fakturan inte krediteras också.`
}

/** How many invoices a note names before it says there are more. */
const NAMED_INVOICES = 5

/**
 * What the approver of a credit note registered on its own is told beside its
 * verifikat (preview.compliance_warning): the invoice it concerns, what
 * speaks for crediting a whole invoice instead, a credit it may be a copy of,
 * and a date that is not the document's.
 */
export function ownCreditNotes(
  { target, sameAmount }: Pick<InboxCreditNote, 'target' | 'sameAmount'>,
  reading: Pick<ReturnType<typeof creditNoteFromReading>, 'referencedNumber' | 'creditNoteDate' | 'currency'>,
  creditDate: string,
): string[] {
  const { invoice, candidates } = target
  const named = (row: Pick<CreditTargetCandidate, 'supplier_invoice_number' | 'arrival_number'>) =>
    row.supplier_invoice_number ?? `med ankomstnummer ${row.arrival_number}`
  const list = (rows: CreditTargetCandidate[]) =>
    rows.slice(0, NAMED_INVOICES).map(named).join(', ') + (rows.length > NAMED_INVOICES ? ' med flera' : '')
  const sameTotal = candidates.filter((row) => compareCreditToInvoice({ total: target.credit_total, currency: reading.currency }, row) === 'full')
  const about = (() => {
    switch (target.status) {
      case 'partial':
        return `Kreditfakturan gäller en del av faktura ${named(invoice!)}: ${formatCurrency(target.credit_total ?? 0, invoice!.currency)} av ${formatCurrency(invoice!.total, invoice!.currency)}.`
      case 'matched':
        return `Faktura ${named(invoice!)} från leverantören har samma belopp. Gäller kreditfakturan den ska den fakturan krediteras i stället.`
      case 'ambiguous':
        return `Kreditfakturan kan gälla någon av fakturorna ${list(candidates)}. Gäller den hela någon av dem ska den fakturan krediteras i stället.`
      case 'amount_differs':
        return `Kreditfakturan hänvisar till faktura ${named(invoice!)} på ${formatCurrency(invoice!.total, invoice!.currency)}, men beloppet stämmer inte med den. Kontrollera beloppet mot underlaget.`
      default:
        return reading.referencedNumber
          ? `Kreditfakturan hänvisar till faktura ${reading.referencedNumber}, som inte finns bland leverantörens fakturor i Accounted.`
            + (sameTotal.length > 0 ? ` Samma belopp har faktura ${list(sameTotal)}.` : '')
          : null
    }
  })()
  const copy = sameAmount[0]
  return [
    about,
    copy
      ? `Leverantören har redan en kreditfaktura på samma belopp: ${copy.supplier_invoice_number ?? 'utan nummer'}, ${copy.invoice_date}. Kontrollera att det inte är samma.`
      : null,
    reading.creditNoteDate && reading.creditNoteDate !== creditDate
      ? `Krediten dateras ${creditDate}. På kreditfakturan står ${reading.creditNoteDate}.`
      : null,
    invoice && target.matched_on === 'invoice_number' && creditDate < invoice.invoice_date
      ? `Krediten dateras före fakturan den gäller (${invoice.invoice_date}). Kontrollera datumet.`
      : null,
  ].filter((note): note is string => note !== null)
}
