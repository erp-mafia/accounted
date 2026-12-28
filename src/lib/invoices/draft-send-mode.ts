import { DIGITAL_MAILBOX_PROVIDERS, type DigitalMailboxProviderId } from '@/lib/digital-mailboxes/types'
import {
  resolveChannelOptions,
  resolveEffectiveChannel,
  resolvePeppolChannel,
  type ChannelContext,
  type ChannelOption,
  type EditorChannel,
  type MailboxChannel,
  type MailboxCustomerFacts,
} from '@/lib/invoices/editor/channel'
import { peppolSendingFromSettings } from '@/lib/invoices/editor/peppol-sending'
import { sendOrderForCustomer } from '@/lib/invoices/send-order'

/**
 * The split button an unnumbered draft's page shows (convention 9): the face
 * is a send way, the caret lists the other ways this invoice can take, then
 * "Skapa utan att skicka". The ways and their block reasons are the editor's
 * (resolveChannelOptions), and the face is the editor's primary channel
 * (resolveEffectiveChannel over sendOrderForCustomer): the customer's own
 * way ("Skickas som"), then the company's send order, then e-post, else
 * "Markera som skickad".
 *
 * The send way on the face is always the one the editor's primary takes for
 * this invoice: nothing remembered from another invoice changes it. The last
 * mode used here (user_preferences.ui_state.create_mode under
 * DRAFT_SEND_SURFACE) decides one thing only, whether the face sends or is
 * "Skapa utan att skicka". The split button stores whichever option was
 * pressed, so any stored send way reads as "send". A way picked by hand in
 * the caret is that invoice's press only.
 */

/** The ui_state.create_mode key of the draft page's split button. */
export const DRAFT_SEND_SURFACE = 'invoice_draft_send'

/** Every way out the split button offers: a send way, or the create without a send. */
export type DraftSendMode = EditorChannel | 'create'

/** What the invoice page knows about a saved draft's ways out. */
export interface DraftChannelFacts {
  /** Email can go now (useEmailSending): every plan, without email_send while the month's free emails last. */
  canEmail: boolean
  isSandbox: boolean
  isCreditNote: boolean
  currency: string | null | undefined
  /** Set when the invoice is made under a VAT registration in another country. */
  vatRegistrationId: string | null | undefined
  /** The invoice's customer; null when it was deleted. */
  customer: (MailboxCustomerFacts & { email?: string | null }) | null | undefined
  /** The Peppol transport and the company's access, as GET .../peppol/deliveries answers them. */
  peppolTransportAvailable: boolean
  peppolAccess: { send_enabled?: boolean; remaining_sends?: number | null } | null
  /**
   * GET .../digital-mailbox options: the providers the company sends
   * through, each with whether this invoice can go there (the send's own
   * checks, read on the server).
   */
  mailboxOptions: ReadonlyArray<{ provider: DigitalMailboxProviderId; available: boolean }>
}

/**
 * The editor's channel context for a saved faktura: the same inputs the
 * editor reads off its form, read off the invoice and the page's two
 * supplementary reads. Peppol through peppolSendingFromSettings, as the
 * editor reads /api/settings/peppol.
 */
export function draftChannelContext(facts: DraftChannelFacts): ChannelContext {
  const mailboxReady = {} as Record<MailboxChannel, boolean>
  for (const provider of DIGITAL_MAILBOX_PROVIDERS) {
    mailboxReady[provider] = facts.mailboxOptions.some((option) => option.provider === provider && option.available)
  }
  return {
    documentType: 'invoice',
    canEmail: facts.canEmail,
    isSandbox: facts.isSandbox,
    customerEmail: facts.customer?.email ?? null,
    customerSelected: !!facts.customer,
    peppol: resolvePeppolChannel({
      sending: peppolSendingFromSettings({
        data: { transport: { available: facts.peppolTransportAvailable }, access: facts.peppolAccess },
      }),
      documentType: 'invoice',
      isCreditNote: facts.isCreditNote,
      currency: facts.currency,
      customer: facts.customer,
      registeredAbroad: Boolean(facts.vatRegistrationId),
    }),
    mailboxReady,
  }
}

export interface DraftSendFaceInput {
  context: ChannelContext
  /** customers.invoice_send_way, as stored. */
  customerWay: unknown
  /** company_settings.invoice_send_order, as stored. */
  companyOrder: unknown
  /** The mode stored for DRAFT_SEND_SURFACE, if any: only "create" changes the face. */
  remembered: string | null | undefined
}

export interface DraftSendFace {
  /** The mode on the button's face. */
  face: DraftSendMode
  /** The send ways in menu order, each with whether it can be chosen and why not. */
  options: ChannelOption[]
}

export function resolveDraftSendFace(input: DraftSendFaceInput): DraftSendFace {
  const options = resolveChannelOptions(input.context)
  if (input.remembered === 'create') return { face: 'create', options }
  const order = sendOrderForCustomer(input.customerWay, input.companyOrder)
  return { face: resolveEffectiveChannel(null, input.context, order), options }
}
