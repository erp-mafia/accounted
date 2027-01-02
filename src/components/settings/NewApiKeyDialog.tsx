'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { CopyBlock } from '@/components/settings/CopyBlock'

export function NewApiKeyDialog({ value, onClose }: { value: string; onClose: () => void }) {
  const t = useTranslations('settings_api_keys')
  return (
    <Dialog open={Boolean(value)} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('new_key_dialog_title')}</DialogTitle>
          <DialogDescription>{t('new_key_dialog_description')}</DialogDescription>
        </DialogHeader>
        <div className="ph-no-capture">
          <CopyBlock text={value} copyAriaLabel={t('copy_aria')} />
        </div>
        <DialogFooter>
          <Button onClick={onClose}>{t('done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
