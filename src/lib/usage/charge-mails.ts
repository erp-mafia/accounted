/**
 * The mails about a charge above what is included (requests.ts): the receipt
 * when somebody turns it on, the notice when somebody turns it off, and the
 * question when somebody who does not decide about it wants it on. They go
 * to the people who do (openers.ts). Swedish only, like the other mails a
 * company's people get about its subscription.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { OPEN_COMPANY_PATH } from '@/lib/company/open-link'
import { attestMailHtml, attestMailParagraph } from '@/lib/email/attest-mail-layout'
import { getBaseUrlForBrand, getSenderForCompany } from '@/lib/email/brand-sender'
import { getEmailService } from '@/lib/email/service'
import { sanitizeSubjectLine } from '@/lib/email/user-text'
import { LEGAL_DOCUMENTS } from '@/lib/legal/documents'
import type { Logger } from '@/lib/logger'
import { formatCurrency } from '@/lib/utils'
import { canTurnUsageChargeOff, USAGE_GAUGE_KINDS, USAGE_MORE_SV, USAGE_PRICES, USAGE_UNITS_SV, type UsageKind } from './kinds'
import { usageChargeContacts } from './openers'
import type { CompanyPayer } from './paying'

export type UsageChargeMail = 'on' | 'off' | 'ask'

/** Where the charge is turned on and off, opened in the company the mail is about. */
export const USAGE_SETTINGS_PATH = '/settings/billing?tab=usage'

interface ChargeFacts {
  kind: UsageKind
  /** What is included before the price applies; for bank payments the company's own allowance. */
  included: number
  unitPriceOre: number
}

/** "3 signeringar ingår. Därefter kostar de 10 kr st exkl. moms och faktureras månadsvis i efterskott." */
export function usageTermsSentence({ kind, included, unitPriceOre }: ChargeFacts): string {
  const price = `${formatCurrency(unitPriceOre / 100)} ${USAGE_GAUGE_KINDS.has(kind) ? 'i månaden' : 'st'} exkl. moms`
  if (included <= 0) return `Det kostar ${price} och faktureras månadsvis i efterskott.`
  const often = USAGE_PRICES[kind].includedOnce === undefined && !USAGE_GAUGE_KINDS.has(kind) ? ' i månaden' : ''
  return `${included} ${USAGE_UNITS_SV[kind]} ingår${often}. Därefter kostar de ${price} och faktureras månadsvis i efterskott.`
}

export interface UsageChargeMailData extends ChargeFacts {
  mail: UsageChargeMail
  /** "Du" for the person who pressed, else their name. */
  who: string
  companyName: string
  /** What the person wrote with the question. */
  message?: string | null
  baseUrl: string
  companyId: string
  appName?: string
}

/** The sentences, the button and the line under it, shared by the HTML and the text. */
export function usageChargeMailParts(data: UsageChargeMailData): {
  title: string
  paragraphs: string[]
  button: { label: string; url: string }
  footer: string
} {
  const { kind, mail, who, companyName } = data
  const more = USAGE_MORE_SV[kind]
  const url = `${data.baseUrl}${OPEN_COMPANY_PATH}/${data.companyId}?next=${encodeURIComponent(USAGE_SETTINGS_PATH)}`
  const terms = `Villkor: ${data.baseUrl}${LEGAL_DOCUMENTS.terms.path}`
  if (mail === 'ask') {
    return {
      title: `${who} vill slå på ${more} i ${companyName}`,
      paragraphs: [...(data.message ? [`”${data.message}”`] : []), usageTermsSentence(data)],
      button: { label: 'Slå på', url },
      footer: terms,
    }
  }
  if (mail === 'off') {
    return {
      title: `${who} stängde av ${more} i ${companyName}`,
      paragraphs: ['Det som redan är använt utöver det som ingår kommer på nästa faktura.'],
      button: { label: 'Öppna Användning', url },
      footer: terms,
    }
  }
  return {
    title: `${who} slog på ${more} i ${companyName}`,
    paragraphs: [
      usageTermsSentence(data),
      canTurnUsageChargeOff(kind) ? 'Stäng av när ni vill under Inställningar, Abonnemang, Användning.' : 'Kontakta supporten om ni vill avsluta.',
    ],
    button: { label: 'Öppna Användning', url },
    footer: terms,
  }
}

/**
 * Sends one of them to each recipient, once per address. Answers whether any
 * was sent. Never throws: what the mail is about has happened already, or is
 * stored by the caller.
 */
export async function sendUsageChargeMail(
  service: SupabaseClient,
  input: ChargeFacts & {
    mail: UsageChargeMail
    companyId: string
    actor: { userId: string; email: string | null }
    recipients: ReadonlyArray<{ userId: string; email: string }>
    message?: string | null
    log: Logger
  },
): Promise<boolean> {
  const { companyId, actor, log, mail, kind } = input
  try {
    const emailService = await getEmailService()
    if (!emailService.isConfigured()) return false
    const [company, profile, sender] = await Promise.all([
      service.from('companies').select('name').eq('id', companyId).maybeSingle(),
      service.from('profiles').select('full_name').eq('id', actor.userId).maybeSingle(),
      getSenderForCompany(companyId),
    ])
    const companyName = (company.data as { name: string | null } | null)?.name?.trim() || 'företaget'
    const name = (profile.data as { full_name: string | null } | null)?.full_name?.trim() || actor.email || 'Någon'
    const byAddress = new Map(input.recipients.map((person) => [person.email.trim().toLowerCase(), person.userId]))
    let sent = false
    for (const [to, userId] of byAddress) {
      const data: UsageChargeMailData = {
        ...input,
        who: userId === actor.userId ? 'Du' : name,
        companyName,
        baseUrl: getBaseUrlForBrand(sender.brand),
        appName: sender.brand?.appName,
      }
      const { title, paragraphs, button, footer } = usageChargeMailParts(data)
      const result = await emailService.sendEmail({
        to,
        subject: sanitizeSubjectLine(title),
        html: attestMailHtml({ title, bodyHtml: paragraphs.map(attestMailParagraph).join('\n      '), button, showUrl: true, footer, appName: data.appName }),
        text: [title, '', ...paragraphs.flatMap((text) => [text, '']), `${button.label}: ${button.url}`, '', footer].join('\n'),
        fromName: sender.fromName ?? undefined,
        fromAddress: sender.fromAddress ?? undefined,
        replyTo: sender.replyTo ?? undefined,
      })
      if (result.success) sent = true
      // The address is the recipient's: not logged.
      else log.warn('usage charge mail not sent', { companyId, kind, mail, error: result.error ?? 'unknown' })
    }
    return sent
  } catch (error) {
    log.warn('usage charge mail not sent', { companyId, kind, mail, error: error instanceof Error ? error.message : String(error) })
    return false
  }
}

/**
 * Tells the person who pressed and the people who decide that a charge was
 * turned on or off: the price, the terms and where to change it. Best
 * effort: the charge is already what the mail says.
 */
export async function sendUsageChargeReceipt(
  service: SupabaseClient,
  actor: { companyId: string; userId: string; email: string | null; log: Logger },
  mail: 'on' | 'off',
  charge: ChargeFacts,
  payer: CompanyPayer | null,
): Promise<void> {
  try {
    const contacts = await usageChargeContacts(service, actor.companyId, payer)
    const recipients = [...contacts.filter((person) => person.userId !== actor.userId), ...(actor.email ? [{ userId: actor.userId, email: actor.email }] : [])]
    if (recipients.length > 0) await sendUsageChargeMail(service, { mail, ...charge, companyId: actor.companyId, actor, recipients, log: actor.log })
  } catch (error) {
    actor.log.warn('usage charge receipt not sent', { kind: charge.kind, mail, error: error instanceof Error ? error.message : String(error) })
  }
}
