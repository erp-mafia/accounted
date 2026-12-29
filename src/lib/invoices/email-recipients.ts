export const MAX_INVOICE_EMAIL_RECIPIENTS = 20
export const MAX_INVOICE_EMAIL_COPY_RECIPIENTS = MAX_INVOICE_EMAIL_RECIPIENTS - 1
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export interface ResolveInvoiceEmailRecipientsInput {
  to: string | readonly string[]
  configuredCc?: readonly string[] | null
  configuredBcc?: readonly string[] | null
  customerCc?: readonly string[] | null
  customerBcc?: readonly string[] | null
  additionalCc?: readonly string[]
  additionalBcc?: readonly string[]
}

type ReplyToSettings = {
  invoice_email_reply_to?: string | null
  email?: string | null
}

/**
 * The Reply-To for customer-facing invoice mail (invoice, reminder, payment
 * confirmation). The configured reply address wins, then the company email,
 * then the address of the user who triggered the send. Every email ends with
 * "Svara direkt på det här mejlet"; the templates drop that line when this
 * returns undefined (a cron send for a company with no address at all), so
 * the customer is never told to reply into the platform noreply sender.
 */
export function resolveInvoiceReplyTo(
  settings: ReplyToSettings,
  senderEmail?: string | null,
): string | undefined {
  for (const candidate of [settings.invoice_email_reply_to, settings.email, senderEmail]) {
    const address = candidate?.trim()
    if (address && EMAIL_PATTERN.test(address)) return address
  }
  return undefined
}

export interface ResolvedInvoiceEmailRecipients {
  to: string[]
  cc: string[]
  bcc: string[]
}

export function invoiceEmailRecipientCount(
  recipients: ResolvedInvoiceEmailRecipients,
): number {
  return recipients.to.length + recipients.cc.length + recipients.bcc.length
}

export function exceedsInvoiceEmailRecipientLimit(
  recipients: ResolvedInvoiceEmailRecipients,
): boolean {
  return invoiceEmailRecipientCount(recipients) > MAX_INVOICE_EMAIL_RECIPIENTS
}

export interface InvoiceEmailRecipientCollision {
  address: string
  field: 'additional_cc' | 'additional_bcc'
  conflicts_with:
    | 'to'
    | 'configured_cc'
    | 'configured_bcc'
    | 'customer_cc'
    | 'customer_bcc'
    | 'additional_cc'
    | 'additional_bcc'
}

function normalizedKey(address: string): string {
  return address.trim().toLocaleLowerCase('en-US')
}

function uniqueAddresses(
  addresses: readonly string[],
  used: Set<string>,
): string[] {
  const result: string[] = []

  for (const rawAddress of addresses) {
    const address = rawAddress.trim()
    const key = normalizedKey(address)
    if (!key || used.has(key)) continue
    used.add(key)
    result.push(address)
  }

  return result
}

/**
 * Build the exact recipient lists submitted to the email provider.
 *
 * Only configured addresses are copied: a null or empty company list means
 * no fixed copies (migration 20260914110000 turned the old company-email
 * fallback into explicit lists; the login-email fallback is gone). Recipients
 * are de-duplicated with To taking precedence over CC and CC over BCC.
 */
export function resolveInvoiceEmailRecipients(
  input: ResolveInvoiceEmailRecipientsInput,
): ResolvedInvoiceEmailRecipients {
  const used = new Set<string>()
  const rawTo = typeof input.to === 'string' ? [input.to] : input.to
  const to = uniqueAddresses(rawTo, used)

  const cc = uniqueAddresses(
    [...(input.configuredCc ?? []), ...(input.customerCc ?? []), ...(input.additionalCc ?? [])],
    used,
  )
  const bcc = uniqueAddresses(
    [
      ...(input.configuredBcc ?? []),
      ...(input.customerBcc ?? []),
      ...(input.additionalBcc ?? []),
    ],
    used,
  )

  return { to, cc, bcc }
}

/** The fixed copies of invoice email, as company_settings and the customer row hold them. */
export interface InvoiceEmailCopies {
  invoice_email_cc_addresses?: readonly string[] | null
  invoice_email_bcc_addresses?: readonly string[] | null
}

/**
 * Who an email about an invoice goes to when nothing is added for that one
 * send: the customer, with the company's and the customer's fixed copies. The
 * copy of an invoice, its payment confirmation and its reminder are sent to
 * these, and the check of their domains (lib/email/recipient-domain.ts) asks
 * about the same ones.
 */
export function fixedInvoiceEmailRecipients(
  company: InvoiceEmailCopies | null | undefined,
  customer: InvoiceEmailCopies & { email?: string | null },
): ResolvedInvoiceEmailRecipients {
  return resolveInvoiceEmailRecipients({
    to: customer.email ?? '',
    configuredCc: company?.invoice_email_cc_addresses,
    configuredBcc: company?.invoice_email_bcc_addresses,
    customerCc: customer.invoice_email_cc_addresses,
    customerBcc: customer.invoice_email_bcc_addresses,
  })
}

/** The recipients a person may be told about: a blind copy only the owner and administrators, who set them. */
export function recipientsShownTo(role: string | null | undefined, recipients: ResolvedInvoiceEmailRecipients): string[] {
  const seesBlindCopies = role === 'owner' || role === 'admin'
  return [...recipients.to, ...recipients.cc, ...(seesBlindCopies ? recipients.bcc : [])]
}

/** The domains of `addresses` as they are written, lower case and each once; what is no address has none. */
export function emailDomainsOf(addresses: readonly string[]): string[] {
  const domains = new Set<string>()
  for (const address of addresses) {
    const trimmed = address.trim()
    if (EMAIL_PATTERN.test(trimmed)) domains.add(trimmed.slice(trimmed.lastIndexOf('@') + 1).toLowerCase())
  }
  return [...domains]
}

/**
 * The domains an email about an invoice goes to (fixedInvoiceEmailRecipients),
 * as a person with `role` may see them: what a page that sends several asks
 * the domain check about.
 */
export function mailDomainsShownTo(
  role: string | null | undefined,
  company: InvoiceEmailCopies | null | undefined,
  customer: InvoiceEmailCopies & { email?: string | null },
): string[] {
  return emailDomainsOf(recipientsShownTo(role, fixedInvoiceEmailRecipients(company, customer)))
}

/**
 * Report explicit per-send recipients that would be silently moved or omitted
 * by deterministic To, CC, BCC precedence. Company-level configuration keeps
 * its historical de-duplication behavior, while caller-supplied collisions are
 * rejected before invoice number allocation so the caller can correct them.
 */
export function findAdditionalInvoiceRecipientCollisions(
  input: ResolveInvoiceEmailRecipientsInput,
): InvoiceEmailRecipientCollision[] {
  const occupied = new Map<string, InvoiceEmailRecipientCollision['conflicts_with']>()
  const rawTo = typeof input.to === 'string' ? [input.to] : input.to
  for (const address of rawTo) {
    const key = normalizedKey(address)
    if (key) occupied.set(key, 'to')
  }

  for (const address of input.configuredCc ?? []) {
    const key = normalizedKey(address)
    if (key && !occupied.has(key)) occupied.set(key, 'configured_cc')
  }
  for (const address of input.customerCc ?? []) {
    const key = normalizedKey(address)
    if (key && !occupied.has(key)) occupied.set(key, 'customer_cc')
  }
  for (const address of input.configuredBcc ?? []) {
    const key = normalizedKey(address)
    if (key && !occupied.has(key)) occupied.set(key, 'configured_bcc')
  }
  for (const address of input.customerBcc ?? []) {
    const key = normalizedKey(address)
    if (key && !occupied.has(key)) occupied.set(key, 'customer_bcc')
  }

  const collisions: InvoiceEmailRecipientCollision[] = []
  for (const address of input.additionalCc ?? []) {
    const key = normalizedKey(address)
    if (!key) continue
    const conflict = occupied.get(key)
    if (conflict) {
      collisions.push({ address: address.trim(), field: 'additional_cc', conflicts_with: conflict })
      continue
    }
    occupied.set(key, 'additional_cc')
  }
  for (const address of input.additionalBcc ?? []) {
    const key = normalizedKey(address)
    if (!key) continue
    const conflict = occupied.get(key)
    if (conflict) {
      collisions.push({ address: address.trim(), field: 'additional_bcc', conflicts_with: conflict })
      continue
    }
    occupied.set(key, 'additional_bcc')
  }

  return collisions
}

export function parseInvoiceRecipientText(value: string): string[] {
  const used = new Set<string>()
  return uniqueAddresses(value.split(/[\n,;]+/), used)
}
