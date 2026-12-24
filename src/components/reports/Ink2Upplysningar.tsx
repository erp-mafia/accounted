'use client'

import { useTranslations } from 'next-intl'
import { Table, TableBody } from '@/components/ui/table'
import { RutaCode } from '@/components/reports/DeclarationRutaRow'
import { DeclarationSection } from '@/components/reports/declaration-parts'
import type { ArsredovisningUpplysningar } from '@/lib/reports/ink2/arsredovisning-upplysningar'
import { upplysningarTicked } from '@/lib/reports/ink2/upplysning-boxes'

/**
 * The upplysningar om årsredovisningen as the return files them on INK2S: the
 * ticked box of each answered pair (8040 or 8041, 8044 or 8045), read from
 * the rule the SRU file and the XBRL instance use, so the page and the file
 * cannot disagree. An unanswered pair has no box; Kontrollera warns about it.
 */
export function Ink2Upplysningar({ upplysningar }: { upplysningar: ArsredovisningUpplysningar }) {
  const t = useTranslations('income_tax_steps')
  const boxes = upplysningarTicked(upplysningar)
  if (boxes.length === 0) return null
  return (
    <DeclarationSection title={t('upplysningar_title')}>
      <Table>
        <TableBody>
          {boxes.map((box) => (
            <tr key={box.code} className="border-b-hairline">
              <td className="py-2">
                <RutaCode code={box.code} className="mr-2" />
                {box.upplysning === 'uppdragstagare' ? t('upplysning_uppdragstagare') : t('upplysning_revision')}
              </td>
              <td className="whitespace-nowrap py-2 pl-3 text-right">
                {box.answer ? t('upplysning_yes') : t('upplysning_no')}
              </td>
            </tr>
          ))}
        </TableBody>
      </Table>
    </DeclarationSection>
  )
}
