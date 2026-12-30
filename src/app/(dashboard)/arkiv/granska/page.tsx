import { notFound } from 'next/navigation'
import { getDashboardCompanyId } from '../../request-context'
import { isArkivBrainEnabled, isArkivSectionEnabled } from '@/lib/arkiv/flag'
import { ArkivReview } from '@/components/arkiv/ArkivReview'

/**
 * /arkiv/granska: the two questions Arkiv asks a person (phase 2).
 * "Är du säker på att det här gäller bolaget?" for documents held at the door,
 * and "Vad är det här dokumentet?" for admitted documents the classifier
 * could not settle. Reachable from Att göra; 404 outside the rollout.
 */
export default async function ArkivReviewPage() {
  const companyId = await getDashboardCompanyId()
  // The questions work wherever Dokument is open: a document the model could not name, one held at the door.
  if (!companyId || (!isArkivBrainEnabled(companyId) && !isArkivSectionEnabled(companyId))) notFound()
  return <ArkivReview />
}
