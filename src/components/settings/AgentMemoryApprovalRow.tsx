'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { HelpPopover } from '@/components/ui/help-popover'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/use-toast'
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

  // One line at every width, label left and switch at the end: a
  // SettingsRow stacks below 640px of its own width, which put the switch on
  // a line of its own in the agent picture's 560px panel.
  return (
    <div className="flex items-center gap-2 border-b-hairline py-3">
      <span data-ph-unmask="" className="text-[13px] text-foreground">
        {t('memory_approval_label')}
      </span>
      <HelpPopover className="shrink-0">{t('memory_approval_help')}</HelpPopover>
      <Switch
        className="ml-auto"
        checked={on}
        disabled={!loaded || saving || !canChange}
        aria-label={t('memory_approval_label')}
        onCheckedChange={(next) => void change(next)}
      />
    </div>
  )
}
