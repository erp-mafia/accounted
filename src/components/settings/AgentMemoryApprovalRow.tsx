'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/use-toast'
import { SettingsRow } from '@/components/settings/SettingsRows'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

/**
 * The Minne view's choice whether what agents learn about the company waits
 * for a person (GET/PATCH /api/settings/agent-memory). On: a fact an agent
 * saves waits under Att göra › Att godkänna until someone approves it. Owners
 * and admins change it; everyone else sees it.
 */
export function AgentMemoryApprovalRow() {
  const t = useTranslations('settings')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  // Outside a company (the sandbox) nobody changes it.
  const role = useCompanyOptional()?.role
  const canChange = role === 'owner' || role === 'admin'
  const [on, setOn] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        const res = await fetch('/api/settings/agent-memory')
        const body = await res.json().catch(() => null)
        if (active && res.ok) setOn(body?.data?.requires_approval === true)
      } finally {
        if (active) setLoaded(true)
      }
    })()
    return () => {
      active = false
    }
  }, [])

  async function change(next: boolean) {
    setSaving(true)
    try {
      const res = await fetch('/api/settings/agent-memory', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requires_approval: next }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        toast({ title: t('memory_approval_failed'), description: getErrorMessage(body, { statusCode: res.status, locale }), variant: 'destructive' })
        return
      }
      setOn(body?.data?.requires_approval === true)
    } catch (error) {
      toast({ title: t('memory_approval_failed'), description: getErrorMessage(error, { locale }), variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsRow label={t('memory_approval_label')} help={t('memory_approval_help')}>
      <Switch
        checked={on}
        disabled={!loaded || saving || !canChange}
        aria-label={t('memory_approval_label')}
        onCheckedChange={(next) => void change(next)}
      />
    </SettingsRow>
  )
}
