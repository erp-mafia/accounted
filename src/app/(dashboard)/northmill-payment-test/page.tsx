'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import BankFetch from '@/components/banking/BankFetch'
import { PageHeader } from '@/components/ui/page-header'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Button } from '@/components/ui/button'

export default function NorthmillPaymentTestPage() {
  const t = useTranslations('import')
  const [accounts, setAccounts] = useState<{ id: string; name: string }[] | null>(null)
  const [accountId, setAccountId] = useState('')
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/import/northmill-payment-inspection', { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error('unavailable')
        const body = await response.json() as { accounts: { id: string; name: string }[] }
        if (!controller.signal.aborted) { setAccounts(body.accounts); setAccountId(body.accounts[0]?.id ?? '') }
      }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [])
  return <div className="space-y-6">
    <PageHeader title={t('northmill_payment_test_title')} />
    <p className="text-sm text-muted-foreground">{t('northmill_payment_test_description')}</p>
    <Button asChild variant="outline"><Link href="/northmill-transfers">{t('northmill_payment_test_transfers')}</Link></Button>
    {error && <p role="alert">{t('northmill_payment_test_failed')}</p>}
    {accounts?.length === 0 && <p>{t('northmill_payment_test_no_account')}</p>}
    {accounts && accounts.length > 1 && <div className="max-w-sm space-y-2">
      <Label htmlFor="inspection-account">{t('northmill_payment_test_account')}</Label>
      <Select value={accountId} onValueChange={setAccountId}>
        <SelectTrigger id="inspection-account"><SelectValue /></SelectTrigger>
        <SelectContent>{accounts.map(account => <SelectItem key={account.id} value={account.id}>{account.name}</SelectItem>)}</SelectContent>
      </Select>
    </div>}
    {accountId && <BankFetch key={accountId} bank="northmill-payment-inspection" cashAccountId={accountId} disabled={false} />}
  </div>
}
