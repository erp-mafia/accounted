'use client'

import { useTranslations } from 'next-intl'

/**
 * What the grant allows, stated before and after connecting: the consent
 * screen itself only says "read your email". Prose with no control, so it
 * lives behind the "?" of Källor's Underlag group, not as rows.
 *
 * Everything it claims is what the backend does: the grant is
 * gmail.readonly and nothing else; a search reads only mails that may be the
 * receipt for a specific purchase without an underlag, and only when it is
 * asked for; a mailbox read automatically is looked at as new mail comes in,
 * by sender, subject and attachment names, and only mails that look like
 * receipts or invoices are opened (lib/mail-reader.ts); disconnecting
 * revokes the grant at Google as well as deleting it here. A new claim here
 * needs the code behind it first.
 */
export function MailAccessFacts({ className, automatic = false }: { className?: string; automatic?: boolean }) {
  const t = useTranslations('mail')
  // Where the company has automatic reading, what is read and kept says so.
  const facts = [
    ['access_read_label', 'access_read'],
    ['access_scope_label', automatic ? 'access_scope_auto' : 'access_scope'],
    ['access_kept_label', automatic ? 'access_kept_auto' : 'access_kept'],
    ['access_revoke_label', 'access_revoke'],
  ] as const
  return (
    <div className={className}>
      <p className="font-medium">{t('access_group')}</p>
      <dl className="mt-2 space-y-2">
        {facts.map(([label, text]) => (
          <div key={label}>
            <dt className="font-medium">{t(label)}</dt>
            <dd className="m-0 text-muted-foreground">{t(text)}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}
