'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { UpgradeNote } from '@/components/billing/UpgradeNote'
import { Button } from '@/components/ui/button'
import { AttnLine } from '@/components/ui/attn-line'
import { SupportLink } from '@/components/ui/support-link'
import { ActivationStepper } from '@/components/collections/ActivationStepper'
import { ConnectionSettingsPanel } from '@/components/collections/ConnectionSettingsPanel'
import { ConnectionStatusPanel } from '@/components/collections/ConnectionStatusPanel'
import {
  collectionsErrorMessageFor,
  useCollectionsSettings,
  useCollectionsWords,
  type CollectionsSettingsData,
} from '@/components/collections/collections-client'
import { SettingsLoadError } from '@/components/settings/SettingsLoadError'
import { SettingsLoadingSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import { SettingsGroup, SettingsRow, SettingsRowNote, SettingsSectionHeader } from '@/components/settings/SettingsRows'
import { SettingsFormWrapper } from '@/components/settings/SettingsFormWrapper'
import { InvoiceReminderSettingsForm } from '@/components/settings/InvoiceSettingsForm'
import { useSettings } from '@/components/settings/useSettings'
import { TurnOnRemindersSheet } from '@/components/reminders/TurnOnRemindersSheet'
import { REMINDERS_SENDING_ENABLED } from '@/lib/invoices/reminders-enabled'
import type { ReminderOverview } from '@/lib/reminders/overview'
import type { CompanySettings } from '@/types'

/**
 * Inställningar -> Försäljning och inköp -> Påminnelser och inkasso
 * (/settings/collections), also reached from Fakturor:
 * every reminder and collection setting of the company. The collections
 * part is decided by GET /api/settings/collections alone (build spec 3.1):
 * nothing while the installation keeps collections dark, the paywall note
 * without the paid capability, the activation for an owner or admin, then
 * the connection's status and, once active, its rules. A connection that
 * exists always shows, whatever the start gates say. Below it, the reminder
 * schedule (while reminder sending exists), read from the company settings,
 * so it shows whatever the collections answer is.
 */
export function CollectionsSettingsContent() {
  const { data, failed, loading, reload } = useCollectionsSettings()

  return (
    <div>
      {loading && !data ? (
        <SettingsLoadingSkeleton />
      ) : failed || !data ? (
        <SettingsLoadError onRetry={reload} />
      ) : (
        <CollectionsSettingsBody data={data} reload={reload} />
      )}
      {REMINDERS_SENDING_ENABLED && <ReminderScheduleSettings />}
    </div>
  )
}

/**
 * When automatic reminders go out: the status row with the turn-on sheet and
 * the three reminder days. Only rendered while reminder sending exists
 * (REMINDERS_SENDING_ENABLED): with it switched off product-wide, a status
 * row and three day fields that change nothing are noise, and the saved
 * values stay untouched in company_settings since the form is not mounted.
 */
function ReminderScheduleSettings() {
  const { settings, updateSettings } = useSettings()
  const [remindersOpen, setRemindersOpen] = useState(false)

  if (!settings) return null

  // Only the days: reminders go on and off in the sheet. The settings API
  // still takes send_invoice_reminders (API and MCP callers); this form never
  // sends it, so a tab opened before a turn-on cannot turn reminders off.
  function handleSave(formData: FormData) {
    const updates: Record<string, unknown> = {
      reminder_days_level_1:
        Number.parseInt(formData.get('reminder_days_level_1') as string) || 15,
      reminder_days_level_2:
        Number.parseInt(formData.get('reminder_days_level_2') as string) || 30,
      reminder_days_level_3:
        Number.parseInt(formData.get('reminder_days_level_3') as string) || 45,
    }
    return {
      updates,
      onSuccess: (data: Record<string, unknown>) => {
        updateSettings(data as Partial<CompanySettings>)
      },
    }
  }

  // After the sheet turned reminders on or off or saved the days: the row and the day fields follow.
  function handleRemindersChanged(overview: ReminderOverview) {
    updateSettings({
      send_invoice_reminders: overview.enabled,
      reminders_enabled_at: overview.enabledAt,
      reminder_days_level_1: overview.schedule.days[0],
      reminder_days_level_2: overview.schedule.days[1],
      reminder_days_level_3: overview.schedule.days[2],
    })
  }
  const savedDays = [settings.reminder_days_level_1, settings.reminder_days_level_2, settings.reminder_days_level_3].join('-')

  return (
    <>
      <SettingsFormWrapper onSave={handleSave}>
        {/* Keyed by the saved days: the uncontrolled fields take the days the sheet saved. */}
        <InvoiceReminderSettingsForm key={savedDays} settings={settings} onOpenReminders={() => setRemindersOpen(true)} />
      </SettingsFormWrapper>
      {/* Outside the form: React events cross the sheet's portal, and its fields must not mark this form dirty. */}
      <TurnOnRemindersSheet open={remindersOpen} onOpenChange={setRemindersOpen} onChanged={handleRemindersChanged} />
    </>
  )
}

function CollectionsSettingsBody({ data, reload }: { data: CollectionsSettingsData; reload: () => Promise<void> }) {
  const tCollections = useTranslations('collections')
  const { t, tp, words } = useCollectionsWords(data.availability.displayName ?? data.connection?.displayName)
  const [activating, setActivating] = useState(false)
  const { availability, connection } = data

  const header = <SettingsSectionHeader title={t('title')} intro={tp('intro')} />
  const sandbox = availability.sandbox ? <p className="pt-4 text-xs text-muted-foreground">{tCollections('sandbox_note')}</p> : null
  const health =
    connection && (connection.health === 'degraded' || connection.health === 'action_required') ? (
      <AttnLine className="pt-4">
        {connection.health === 'degraded'
          ? tp('health_degraded', { cause: collectionsErrorMessageFor(connection.healthCause, words.provider) })
          : tp('health_action_required', {
              action: t(connection.healthAction === 'retry_later' ? 'health_action_retry_later' : 'health_action_contact_support'),
            })}
      </AttnLine>
    ) : null

  // A connection is shown whatever the start gates say: it may carry work.
  if (connection) {
    const notSubmitted = connection.state === 'connecting' && connection.subStatus === 'not_started' && !connection.submittedAt && !connection.onboarded
    return (
      <div>
        {header}
        {sandbox}
        {health}
        {notSubmitted && data.canManage && data.activation && availability.start !== 'hidden' ? (
          <ActivationStepper data={data} onChanged={reload} />
        ) : null}
        <ConnectionStatusPanel data={data} connection={connection} onChanged={reload} />
        {connection.state === 'active' ? <ConnectionSettingsPanel data={data} connection={connection} onChanged={reload} /> : null}
      </div>
    )
  }

  // Why it cannot start, and the way on: support opens it for the company.
  const unavailableRow = (reason: string) => (
    <SettingsGroup>
      <SettingsRow label={t('status_label')}>
        <SettingsRowNote>
          {reason}{' '}
          <SupportLink variant="inline" className="text-xs" subject={t('unavailable_support_subject')}>
            {t('unavailable_support')}
          </SupportLink>
        </SettingsRowNote>
      </SettingsRow>
    </SettingsGroup>
  )

  if (availability.start === 'hidden') {
    return (
      <div>
        {header}
        {unavailableRow(t('unavailable'))}
      </div>
    )
  }

  if (availability.start === 'upgrade') {
    return (
      <div>
        {header}
        <UpgradeNote className="mt-8">{tCollections('upgrade_note', { provider: words.provider })}</UpgradeNote>
      </div>
    )
  }

  const offered = data.provider !== null && data.provider.features.stepApprovalAction && !!data.provider.profile.termsVersion
  return (
    <div>
      {header}
      {sandbox}
      {!offered ? (
        unavailableRow(t('unavailable_not_offered'))
      ) : !data.canManage ? (
        <SettingsGroup>
          <SettingsRow label={t('status_label')}>
            <SettingsRowNote>{t('status_not_started')}</SettingsRowNote>
          </SettingsRow>
          <SettingsRow label={t('activate')} borderless>
            <SettingsRowNote>{t('admin_only')}</SettingsRowNote>
          </SettingsRow>
        </SettingsGroup>
      ) : activating ? (
        <ActivationStepper data={data} onChanged={reload} />
      ) : (
        <SettingsGroup>
          <SettingsRow label={t('status_label')}>
            <SettingsRowNote>{t('status_not_started')}</SettingsRowNote>
          </SettingsRow>
          {data.provider?.profile.feeSummarySv ? (
            <SettingsRow label={t('fee_summary_heading')} align="baseline">
              <span className="whitespace-pre-line text-muted-foreground">{data.provider.profile.feeSummarySv}</span>
            </SettingsRow>
          ) : null}
          <div className="flex justify-end pt-6">
            <Button onClick={() => setActivating(true)}>{t('activate')}</Button>
          </div>
        </SettingsGroup>
      )}
    </div>
  )
}
