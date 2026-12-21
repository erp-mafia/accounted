'use client'

import { useTranslations } from 'next-intl'
import { PuzzlePieceIcon, type Icon } from '@/components/icons'
import { EmptyState } from '@/components/ui/empty-state'

interface EmptyExtensionStateProps {
  title?: string
  description?: string
  icon?: Icon
}

/** An extension with nothing to show: the shared state block (Stil v3), in place of the first row. */
export default function EmptyExtensionState({
  title,
  description,
  icon = PuzzlePieceIcon,
}: EmptyExtensionStateProps) {
  const t = useTranslations('common')
  return (
    <EmptyState
      icon={icon}
      title={title ?? t('extension_empty_title')}
      description={description ?? t('extension_empty_description')}
    />
  )
}
