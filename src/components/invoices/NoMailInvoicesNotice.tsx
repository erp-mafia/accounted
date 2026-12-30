'use client'

import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { useDomainsWithoutMail } from '@/components/invoices/use-no-mail-domains'
import { noMailInBatch, type BatchEmail } from '@/lib/invoices/no-mail-batch'

/**
 * NoMailDomainsNotice for a send of several invoices (the bulk send, the daily
 * reminders, the reminders picked when they are turned on): names the invoices
 * whose email goes to a domain that takes no mail, before the person sends. A
 * domain all of them go to, the company's own fixed copy, is said once.
 */
export function NoMailInvoicesNotice({
  emails,
}: {
  /** Every row that could be emailed; `goes` is whether it is part of the send as it stands. */
  emails: readonly (BatchEmail & { goes: boolean })[]
}) {
  const t = useTranslations('invoice_send_dialog')
  const locale = useLocale() === 'en' ? 'en-GB' : 'sv-SE'
  const going = emails.filter(({ goes }) => goes)
  const noMail = useDomainsWithoutMail([...new Set(going.flatMap(({ domains }) => domains))])
  const { all, some } = noMailInBatch(going, noMail)
  if (all.length === 0 && some.length === 0) return null
  const invoices = some.map(({ name, domains }) => `${name} (${domains.join(', ')})`)
  return (
    <AttnLine>
      {/* data-ph-mask: the customers' names and domains. */}
      <span data-ph-mask="">
        {[
          some.length > 0 &&
            t('recipient_domain_invoices_no_mail', {
              invoices: new Intl.ListFormat(locale, { type: 'conjunction' }).format(new Set(invoices)),
              domains: new Set(some.flatMap(({ domains }) => domains)).size,
            }),
          all.length > 0 && t('recipient_domain_all_no_mail', { domains: all.join(', '), count: all.length }),
        ]
          .filter(Boolean)
          .join(' ')}
      </span>
    </AttnLine>
  )
}
